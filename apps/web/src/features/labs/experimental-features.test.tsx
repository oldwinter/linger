import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadLibraryRoute } from "@/app/routes/library-route-loaders";
import { loadSecondaryRoute } from "@/app/routes/secondary-route-loaders";
import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { ToastViewport } from "@/components/ui/toast";
import { BotFmMiniBar } from "@/features/bot-fm/bot-fm-mini-bar";
import { resetBotFmSession } from "@/features/bot-fm/store";
import {
  closeTearOff,
  openTearOff,
  useTearOff,
} from "@/features/pinned-widgets/tear-off";
import { TearOffHost } from "@/features/pinned-widgets/tear-off-host";
import { TearOffHandle } from "@/features/rooms/chat/message-action-button";
import { OwnMessageReceipts } from "@/features/rooms/chat/own-message-receipts";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { LayoutLauncher } from "@/features/rooms/living-ui/launcher";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import uxA11yW1ZhCN from "@/i18n/locales/lingerx/ux-a11y-w1.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  EXPERIMENTAL_FEATURES,
  EXPERIMENTAL_FEATURE_IDS,
  experimentalFeatureForJumpPlace,
  experimentalFeatureForNavItem,
} from "./experimental-features";
import {
  ExperimentalFeaturesProvider,
  useExperimentalFeature,
  useExperimentalFeaturesControl,
} from "./experimental-features-context";
import {
  disableAllExperimentalFeatures,
  disableAllExperimentalFeaturesWithStatus,
  experimentalFeaturesStorageKey,
  isExperimentalFeaturesSessionFallbackActive,
  readExperimentalFeatures,
  resetExperimentalFeaturesSessionFallback,
  restoreExperimentalFeatures,
  setExperimentalFeatureEnabled,
} from "./experimental-features-store";
import { ExperimentalGate } from "./experimental-gate";
import { ExperimentalRouteGate } from "./experimental-route-gate";
import { LabsSettingsPage } from "./labs-settings-page";

function createInterfaceContextValue(simple: boolean) {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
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
    simple,
  };
}

function makeHumanMessage(): TeamHubMessage {
  return {
    author: {
      display_name: "Alex",
      id: "act_human_1",
      kind: "human",
    },
    created_at: "2026-12-13T08:00:00Z",
    id: "msg_1",
    message_kind: "conversation",
    raw_message: "hello world",
    room_id: "room_1",
    room_seq: 1,
    tenant_id: "tenant_1",
  } as TeamHubMessage;
}

describe("Experimental features (Labs)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetExperimentalFeaturesSessionFallback();
    clearToasts();
    closeTearOff();
    resetBotFmSession();
  });

  afterEach(() => {
    resetLanguageForTest();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetExperimentalFeaturesSessionFallback();
    clearToasts();
    closeTearOff();
    resetBotFmSession();
  });

  it("defaults all Labs to off and enforces strict Everyday mode isolation across every feature", () => {
    expect(EXPERIMENTAL_FEATURE_IDS).toEqual([
      "living-ui",
      "life-alchemy",
      "tear-off-pinned-cards",
      "live-studio",
      "local-jury",
      "voice-companion-bot-fm",
      "instant-replay",
    ]);
    for (const def of EXPERIMENTAL_FEATURES) {
      expect(def.defaultEnabled).toBe(false);
      expect(def.allowInSimpleMode).toBe(false);
    }
    expect(experimentalFeatureForNavItem("studio")).toBe("live-studio");
    expect(experimentalFeatureForNavItem("briefing")).toBe(
      "voice-companion-bot-fm",
    );
    expect(experimentalFeatureForJumpPlace("studio")).toBe("live-studio");
    expect(experimentalFeatureForJumpPlace("briefing")).toBe(
      "voice-companion-bot-fm",
    );
  });

  it("isolates storage per account, preserves unknown future IDs, and handles invalid JSON", () => {
    const keyA = experimentalFeaturesStorageKey("acct_a");
    window.localStorage.setItem(
      keyA,
      JSON.stringify({
        version: 1,
        enabled: {
          "life-alchemy": true,
          "future-experimental-id": true,
        },
      }),
    );

    expect(readExperimentalFeatures("acct_a")["life-alchemy"]).toBe(true);
    expect(readExperimentalFeatures("acct_b")["life-alchemy"]).toBe(false);

    setExperimentalFeatureEnabled("acct_a", "local-jury", true);
    const saved = JSON.parse(window.localStorage.getItem(keyA) ?? "{}") as {
      enabled: Record<string, boolean>;
    };
    expect(saved.enabled["future-experimental-id"]).toBe(true);
    expect(saved.enabled["local-jury"]).toBe(true);

    const disabled = disableAllExperimentalFeatures("acct_a");
    expect(disabled).toEqual(["life-alchemy", "local-jury"]);
    expect(readExperimentalFeatures("acct_a")["life-alchemy"]).toBe(false);
    // Unknown future flag remains untouched on Disable all.
    const afterDisable = JSON.parse(
      window.localStorage.getItem(keyA) ?? "{}",
    ) as { enabled: Record<string, boolean> };
    expect(afterDisable.enabled["future-experimental-id"]).toBe(true);

    restoreExperimentalFeatures("acct_a", disabled);
    expect(readExperimentalFeatures("acct_a")["life-alchemy"]).toBe(true);
    expect(readExperimentalFeatures("acct_a")["local-jury"]).toBe(true);

    window.localStorage.setItem(keyA, "{corrupted");
    expect(readExperimentalFeatures("acct_a")["life-alchemy"]).toBe(false);
  });

  it("synchronizes cross-tab storage updates and enforces Simple Mode isolation", () => {
    function Probe() {
      const effective = useExperimentalFeature("instant-replay");
      const control = useExperimentalFeaturesControl();
      return (
        <div>
          <span data-testid="effective">{String(effective)}</span>
          <span data-testid="raw">
            {String(control.isRawEnabled("instant-replay"))}
          </span>
          <span data-testid="nav-studio">
            {String(control.isNavItemVisible("studio"))}
          </span>
          <span data-testid="jump-briefing">
            {String(control.isJumpPlaceVisible("briefing"))}
          </span>
          <ExperimentalGate id="instant-replay">
            <span data-testid="gated-child">visible</span>
          </ExperimentalGate>
        </div>
      );
    }

    const { rerender } = render(
      <InterfaceContext value={createInterfaceContextValue(false)}>
        <ExperimentalFeaturesProvider accountId="acct_sync">
          <Probe />
        </ExperimentalFeaturesProvider>
      </InterfaceContext>,
    );

    expect(screen.getByTestId("effective").textContent).toBe("false");
    expect(screen.queryByTestId("gated-child")).toBeNull();
    expect(screen.getByTestId("nav-studio").textContent).toBe("false");
    expect(screen.getByTestId("jump-briefing").textContent).toBe("false");

    // Simulate another browser tab updating localStorage.
    act(() => {
      window.localStorage.setItem(
        experimentalFeaturesStorageKey("acct_sync"),
        JSON.stringify({
          version: 1,
          enabled: {
            "instant-replay": true,
            "live-studio": true,
            "voice-companion-bot-fm": true,
          },
        }),
      );
      window.dispatchEvent(new StorageEvent("storage"));
    });

    expect(screen.getByTestId("effective").textContent).toBe("true");
    expect(screen.getByTestId("gated-child")).toBeTruthy();
    expect(screen.getByTestId("nav-studio").textContent).toBe("true");
    expect(screen.getByTestId("jump-briefing").textContent).toBe("true");

    // Switching to Everyday Mode hides every experimental entry (including Studio and Briefing/Radio)
    // while preserving the raw stored preferences for Engineering Mode.
    rerender(
      <InterfaceContext value={createInterfaceContextValue(true)}>
        <ExperimentalFeaturesProvider accountId="acct_sync">
          <Probe />
        </ExperimentalFeaturesProvider>
      </InterfaceContext>,
    );

    expect(screen.getByTestId("raw").textContent).toBe("true");
    expect(screen.getByTestId("effective").textContent).toBe("false");
    expect(screen.queryByTestId("gated-child")).toBeNull();
    expect(screen.getByTestId("nav-studio").textContent).toBe("false");
    expect(screen.getByTestId("jump-briefing").textContent).toBe("false");
  });

  it("renders Settings -> Experimental features with live toggle, Open link, Disable all + Undo, and preserves feature data", () => {
    // Seed feature-owned localStorage data that must never be deleted on toggle off.
    const layoutKey = 'linger:agent-layout:v1:["tenant_1","acct_1","comp_1"]';
    const zineKey = "lingerx:sunday-zine:moments:tenant_1";
    window.localStorage.setItem(
      layoutKey,
      '{"variant":"A","reveal":true,"expiresAt":null}',
    );
    window.localStorage.setItem(
      zineKey,
      '[{"id":"m1","text":"quiet morning"}]',
    );

    render(
      <MemoryRouter initialEntries={["/t/tenant_1/settings/labs"]}>
        <InterfaceContext value={createInterfaceContextValue(false)}>
          <ExperimentalFeaturesProvider accountId="acct_1">
            <Routes>
              <Route
                element={
                  <>
                    <LabsSettingsPage />
                    <ToastViewport />
                  </>
                }
                path="/t/:tenantId/settings/labs"
              />
            </Routes>
          </ExperimentalFeaturesProvider>
        </InterfaceContext>
      </MemoryRouter>,
    );

    const disableAllButton = screen.getByRole("button", {
      name: "Disable all",
    });
    expect(disableAllButton).toBeDisabled();

    const lifeAlchemyToggle = screen.getByTestId("lab-toggle-life-alchemy");
    const livingUiToggle = screen.getByTestId("lab-toggle-living-ui");
    expect(lifeAlchemyToggle).not.toBeChecked();
    expect(livingUiToggle).not.toBeChecked();

    fireEvent.click(lifeAlchemyToggle);
    fireEvent.click(livingUiToggle);

    expect(lifeAlchemyToggle).toBeChecked();
    expect(livingUiToggle).toBeChecked();
    expect(disableAllButton).toBeEnabled();
    // Standalone route feature exposes direct "Open" link when enabled.
    const openLink = screen.getByRole("link", { name: /^Open / });
    expect(openLink.getAttribute("href")).toBe(
      "/t/tenant_1/library/life-alchemy",
    );

    // Click Disable all -> turns all off and shows Undo toast.
    fireEvent.click(disableAllButton);
    expect(lifeAlchemyToggle).not.toBeChecked();
    expect(livingUiToggle).not.toBeChecked();
    expect(disableAllButton).toBeDisabled();

    // Feature-owned local data is completely preserved.
    expect(window.localStorage.getItem(layoutKey)).toContain('"variant":"A"');
    expect(window.localStorage.getItem(zineKey)).toContain("quiet morning");

    // Click Undo in toast -> restores exact previous selection.
    const toasts = getToastsSnapshot();
    expect(toasts).toHaveLength(1);
    const undoButton = screen.getByRole("button", { name: "Undo" });
    fireEvent.click(undoButton);

    expect(lifeAlchemyToggle).toBeChecked();
    expect(livingUiToggle).toBeChecked();
  });

  it("shows Simple Mode notice on LabsSettingsPage when Simple Mode is active", () => {
    render(
      <MemoryRouter initialEntries={["/t/tenant_1/settings/labs"]}>
        <InterfaceContext value={createInterfaceContextValue(true)}>
          <ExperimentalFeaturesProvider accountId="acct_simple">
            <Routes>
              <Route
                element={<LabsSettingsPage />}
                path="/t/:tenantId/settings/labs"
              />
            </Routes>
          </ExperimentalFeaturesProvider>
        </InterfaceContext>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("labs-simple-mode-notice")).toBeTruthy();
  });

  it.each([
    "life-alchemy",
    "tear-off-pinned-cards",
    "live-studio",
    "voice-companion-bot-fm",
  ] as const)(
    "keeps the opt-in gate and shows Everyday restrictions for %s",
    async (featureId) => {
      const load = vi.fn(async () => ({
        Component: () => <div>Loaded lab</div>,
      }));
      render(
        <MemoryRouter>
          <InterfaceContext value={createInterfaceContextValue(true)}>
            <ExperimentalFeaturesProvider accountId="acct_everyday">
              <ExperimentalRouteGate featureId={featureId} load={load} />
            </ExperimentalFeaturesProvider>
          </InterfaceContext>
        </MemoryRouter>,
      );
      expect(load).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Enable and open" }));
      expect(await screen.findByText("Loaded lab")).toBeVisible();
      expect(
        Boolean(screen.queryByTestId("experimental-route-simple-banner")),
      ).toBe(true);
    },
  );

  it("gates direct experimental route visits and mounts target in-place on Enable and open", async () => {
    const loadSpy = vi.fn(async () => ({
      Component: function FakeLifeAlchemy() {
        return <div data-testid="loaded-life-alchemy">Loaded receipts</div>;
      },
    }));

    render(
      <MemoryRouter initialEntries={["/t/tenant_1/library/life-alchemy"]}>
        <InterfaceContext value={createInterfaceContextValue(false)}>
          <ExperimentalFeaturesProvider accountId="acct_route">
            <Routes>
              <Route
                element={
                  <ExperimentalRouteGate
                    featureId="life-alchemy"
                    load={loadSpy}
                  />
                }
                path="/t/:tenantId/library/life-alchemy"
              />
            </Routes>
          </ExperimentalFeaturesProvider>
        </InterfaceContext>
      </MemoryRouter>,
    );

    expect(
      screen.getByTestId("experimental-route-gate-life-alchemy"),
    ).toBeTruthy();
    expect(loadSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Enable and open" }));

    await waitFor(() => {
      expect(screen.getByTestId("loaded-life-alchemy")).toBeTruthy();
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(readExperimentalFeatures("acct_route")["life-alchemy"]).toBe(true);
  });

  it("gates every standalone experimental route loader including /library/pinned-cards and mounts PinnedWidgetsPage only when enabled (#2927)", async () => {
    const [
      lifeAlchemyRoute,
      pinnedCardsRoute,
      studioRoute,
      briefingRoute,
      worldRadioRoute,
    ] = await Promise.all([
      loadLibraryRoute("life-alchemy"),
      loadLibraryRoute("pinned-cards"),
      loadSecondaryRoute("studio"),
      loadSecondaryRoute("briefing"),
      loadSecondaryRoute("world-radio"),
    ]);

    expect(lifeAlchemyRoute.Component.displayName).toBe(
      "GatedExperimentalRoute(life-alchemy)",
    );
    expect(pinnedCardsRoute.Component.displayName).toBe(
      "GatedExperimentalRoute(tear-off-pinned-cards)",
    );
    expect(studioRoute.Component.displayName).toBe(
      "GatedExperimentalRoute(live-studio)",
    );
    expect(briefingRoute.Component.displayName).toBe(
      "GatedExperimentalRoute(voice-companion-bot-fm)",
    );
    expect(worldRadioRoute.Component.displayName).toBe(
      "GatedExperimentalRoute(voice-companion-bot-fm)",
    );

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let pinnedWidgetsRequests = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => {
      pinnedWidgetsRequests += 1;
      return {
        desktop_pinned_count: 0,
        items: [],
        max_desktop_pinned: 3,
        max_widgets: 20,
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const PinnedCardsRouteComponent = pinnedCardsRoute.Component;

    // 1. Everyday Mode with Labs off: direct navigation hits ExperimentalRouteGate and never mounts PinnedWidgetsPage.
    const everydayView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/library/pinned-cards`]}
          >
            <InterfaceContext value={createInterfaceContextValue(true)}>
              <ExperimentalFeaturesProvider accountId="acct_pinned_gate">
                <Routes>
                  <Route
                    element={<PinnedCardsRouteComponent />}
                    path="/t/:tenantId/library/pinned-cards"
                  />
                </Routes>
              </ExperimentalFeaturesProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.getByTestId("experimental-route-gate-tear-off-pinned-cards"),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        name: "Commute briefing tear-off & Pinned live cards is currently turned off",
      }),
    ).toBeVisible();
    expect(screen.getByText(/Simple Mode is active\./i)).toBeVisible();
    expect(screen.queryByTestId("pinned-widgets-cloud-quota")).toBeNull();
    expect(screen.queryByTestId("pinned-widgets-empty")).toBeNull();
    expect(pinnedWidgetsRequests).toBe(0);
    everydayView.unmount();

    // 2. Engineering Mode with tear-off-pinned-cards enabled: renders PinnedWidgetsPage normally without Everyday banner.
    setExperimentalFeatureEnabled(
      "acct_pinned_gate",
      "tear-off-pinned-cards",
      true,
    );
    const engineeringView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/library/pinned-cards`]}
          >
            <InterfaceContext value={createInterfaceContextValue(false)}>
              <ExperimentalFeaturesProvider accountId="acct_pinned_gate">
                <Routes>
                  <Route
                    element={<PinnedCardsRouteComponent />}
                    path="/t/:tenantId/library/pinned-cards"
                  />
                </Routes>
              </ExperimentalFeaturesProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.queryByTestId("experimental-route-gate-tear-off-pinned-cards"),
    ).toBeNull();
    expect(screen.queryByTestId("experimental-route-simple-banner")).toBeNull();
    expect(await screen.findByTestId("pinned-widgets-empty")).toBeVisible();
    expect(screen.getByTestId("pinned-widgets-cloud-quota")).toHaveTextContent(
      "0 / 20 saved",
    );
    expect(pinnedWidgetsRequests).toBeGreaterThanOrEqual(1);
    engineeringView.unmount();
    queryClient.clear();
  });

  it("hides Instant Replay, TearOffHandle, TearOffHost, LayoutLauncher, and BotFmMiniBar by default and cleans up on disable", () => {
    function TearOffProbe() {
      const active = useTearOff();
      return <span data-testid="tearoff-active">{active ? "yes" : "no"}</span>;
    }

    const message = makeHumanMessage();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <InterfaceContext value={createInterfaceContextValue(false)}>
            <ExperimentalFeaturesProvider accountId="acct_gate">
              <OwnMessageReceipts allowReplay message={message} />
              <TearOffHandle
                label="Tear off"
                onOpen={vi.fn()}
                releaseLabel="Release"
              />
              <TearOffHost rooms={[]} tenantId="tenant_1" />
              <TearOffProbe />
              <BotFmMiniBar rooms={[]} tenantId="tenant_1" />
              <LayoutLauncher
                original={false}
                preference={{ choice: null, expired: false, save: vi.fn() }}
                rows={[]}
                setOriginal={vi.fn()}
              />
            </ExperimentalFeaturesProvider>
          </InterfaceContext>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Everything experimental is strictly hidden by default.
    expect(
      screen.queryByRole("button", { name: /Instant Replay/i }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Tear off" })).toBeNull();
    expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Try two layouts/i }),
    ).toBeNull();

    // Enable tear-off, open it, then disable -> TearOffHost closes active drawer cleanly.
    act(() => {
      setExperimentalFeatureEnabled("acct_gate", "tear-off-pinned-cards", true);
    });
    expect(screen.getByRole("button", { name: "Tear off" })).toBeTruthy();

    act(() => {
      openTearOff({
        messageId: "msg_1",
        roomId: "room_1",
        tenantId: "tenant_1",
        text: "Last 7 days, 3 minutes",
      });
    });
    expect(screen.getByTestId("tearoff-active").textContent).toBe("yes");

    act(() => {
      setExperimentalFeatureEnabled(
        "acct_gate",
        "tear-off-pinned-cards",
        false,
      );
    });
    expect(screen.getByTestId("tearoff-active").textContent).toBe("no");
    expect(screen.queryByRole("button", { name: "Tear off" })).toBeNull();

    // Instant replay stays hidden in Simple Mode even when enabled in storage.
    act(() => {
      setExperimentalFeatureEnabled("acct_gate", "instant-replay", true);
    });
    expect(
      screen.getByRole("button", { name: /Instant Replay/i }),
    ).toBeTruthy();

    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <InterfaceContext value={createInterfaceContextValue(true)}>
            <ExperimentalFeaturesProvider accountId="acct_gate">
              <OwnMessageReceipts allowReplay message={message} />
            </ExperimentalFeaturesProvider>
          </InterfaceContext>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(
      screen.queryByRole("button", { name: /Instant Replay/i }),
    ).toBeNull();
    queryClient.clear();
  });

  it("handles localStorage write failures honestly with session-only fallback, danger toasts, and working Route Gate (#1001)", async () => {
    setExperimentalFeatureEnabled("acct_quota", "live-studio", true);

    const quotaError = new DOMException(
      "Storage quota exceeded",
      "QuotaExceededError",
    );
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw quotaError;
      });
    const removeItemSpy = vi
      .spyOn(Storage.prototype, "removeItem")
      .mockImplementation(() => {
        throw quotaError;
      });

    const { unmount } = render(
      <MemoryRouter initialEntries={["/t/tenant_1/settings/labs"]}>
        <InterfaceContext value={createInterfaceContextValue(false)}>
          <ExperimentalFeaturesProvider accountId="acct_quota">
            <Routes>
              <Route
                element={
                  <>
                    <LabsSettingsPage />
                    <ToastViewport />
                  </>
                }
                path="/t/:tenantId/settings/labs"
              />
            </Routes>
          </ExperimentalFeaturesProvider>
        </InterfaceContext>
      </MemoryRouter>,
    );

    const studioToggle = screen.getByTestId("lab-toggle-live-studio");
    const lifeAlchemyToggle = screen.getByTestId("lab-toggle-life-alchemy");
    expect(studioToggle).toBeChecked();
    expect(lifeAlchemyToggle).not.toBeChecked();
    expect(screen.queryByTestId("labs-storage-fallback-notice")).toBeNull();

    // 1. Toggling a feature under QuotaExceededError applies in-session (never snaps back)
    // and alerts the person that browser storage could not be updated.
    fireEvent.click(lifeAlchemyToggle);
    expect(lifeAlchemyToggle).toBeChecked();
    expect(isExperimentalFeaturesSessionFallbackActive("acct_quota")).toBe(
      true,
    );
    expect(screen.getByTestId("labs-storage-fallback-notice")).toHaveAttribute(
      "role",
      "alert",
    );
    expect(getToastsSnapshot().at(-1)).toMatchObject({
      message: expect.stringContaining("session only"),
      tone: "danger",
    });

    // 2. Disable all turns features off in-session and emits a danger session-only toast
    // instead of a fake neutral success toast while keeping Undo functional.
    clearToasts();
    const disableAllButton = screen.getByRole("button", {
      name: "Disable all",
    });
    fireEvent.click(disableAllButton);
    expect(studioToggle).not.toBeChecked();
    expect(lifeAlchemyToggle).not.toBeChecked();
    expect(disableAllButton).toBeDisabled();
    const disableToast = getToastsSnapshot().at(-1);
    expect(disableToast?.tone).toBe("danger");
    expect(disableToast?.message).toContain("session only");

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(studioToggle).toBeChecked();
    expect(lifeAlchemyToggle).toBeChecked();

    // 3. Direct store status helper reports persisted: false on storage failure.
    const statusResult = disableAllExperimentalFeaturesWithStatus("acct_quota");
    expect(statusResult.persisted).toBe(false);
    expect(statusResult.disabled).toEqual(["life-alchemy", "live-studio"]);
    expect(readExperimentalFeatures("acct_quota")["live-studio"]).toBe(false);
    unmount();

    // 4. ExperimentalRouteGate unlocks in-place and shows danger toast even when storage rejects writes.
    clearToasts();
    const loadSpy = vi.fn(async () => ({
      Component: function FakeBriefing() {
        return <div data-testid="loaded-briefing">Briefing ready</div>;
      },
    }));
    render(
      <MemoryRouter initialEntries={["/t/tenant_1/briefing"]}>
        <InterfaceContext value={createInterfaceContextValue(false)}>
          <ExperimentalFeaturesProvider accountId="acct_quota">
            <Routes>
              <Route
                element={
                  <>
                    <ExperimentalRouteGate
                      featureId="voice-companion-bot-fm"
                      load={loadSpy}
                    />
                    <ToastViewport />
                  </>
                }
                path="/t/:tenantId/briefing"
              />
            </Routes>
          </ExperimentalFeaturesProvider>
        </InterfaceContext>
      </MemoryRouter>,
    );

    expect(
      screen.getByTestId("experimental-route-gate-voice-companion-bot-fm"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Enable and open" }));

    await waitFor(() => {
      expect(screen.getByTestId("loaded-briefing")).toBeTruthy();
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(getToastsSnapshot().at(-1)).toMatchObject({
      message: expect.stringContaining("session only"),
      tone: "danger",
    });

    // 5. Once browser storage recovers, subsequent writes clear fallback mode cleanly.
    setItemSpy.mockRestore();
    removeItemSpy.mockRestore();
    expect(
      setExperimentalFeatureEnabled("acct_quota", "live-studio", true),
    ).toBe(true);
    expect(isExperimentalFeaturesSessionFallbackActive("acct_quota")).toBe(
      false,
    );
  });

  it("survives SecurityError on both reads and writes and clears session fallback on cross-tab storage sync", () => {
    const securityError = new DOMException(
      "Storage access denied",
      "SecurityError",
    );
    const getItemSpy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw securityError;
      });
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw securityError;
      });

    expect(readExperimentalFeatures("acct_sec")["local-jury"]).toBe(false);
    expect(setExperimentalFeatureEnabled("acct_sec", "local-jury", true)).toBe(
      false,
    );
    expect(readExperimentalFeatures("acct_sec")["local-jury"]).toBe(true);
    expect(isExperimentalFeaturesSessionFallbackActive("acct_sec")).toBe(true);

    getItemSpy.mockRestore();
    setItemSpy.mockRestore();

    // Cross-tab storage update clears the stale session fallback for that account.
    function Probe() {
      const labs = useExperimentalFeaturesControl();
      return (
        <span data-testid="fallback-flag">{String(labs.storageFallback)}</span>
      );
    }
    render(
      <InterfaceContext value={createInterfaceContextValue(false)}>
        <ExperimentalFeaturesProvider accountId="acct_sec">
          <Probe />
        </ExperimentalFeaturesProvider>
      </InterfaceContext>,
    );
    expect(screen.getByTestId("fallback-flag").textContent).toBe("true");

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: experimentalFeaturesStorageKey("acct_sec"),
        }),
      );
    });
    expect(screen.getByTestId("fallback-flag").textContent).toBe("false");
  });

  it.each(["en", "zh-CN"] as const)(
    "gives every enabled experimental Open link a unique target-scoped accessible name while keeping compact visible text (%s)",
    async (language) => {
      await setLanguage(language);
      const routeFeatures = EXPERIMENTAL_FEATURES.filter((feature) =>
        Boolean(feature.routeSuffix),
      );
      expect(routeFeatures).toHaveLength(4);
      for (const feature of routeFeatures) {
        setExperimentalFeatureEnabled("acct_a11y", feature.id, true);
      }

      render(
        <MemoryRouter initialEntries={["/t/tenant_1/settings/labs"]}>
          <InterfaceContext value={createInterfaceContextValue(false)}>
            <ExperimentalFeaturesProvider accountId="acct_a11y">
              <Routes>
                <Route
                  element={<LabsSettingsPage />}
                  path="/t/:tenantId/settings/labs"
                />
              </Routes>
            </ExperimentalFeaturesProvider>
          </InterfaceContext>
        </MemoryRouter>,
      );

      const expectedVisibleLabel =
        language === "zh-CN" ? zhCN.labs.openFeature : "Open";
      const expectedFeatureTitles =
        language === "zh-CN"
          ? [
              zhCN.labs.featureLifeAlchemyTitle,
              zhCN.labs.featureTearOffPinnedCardsTitle,
              zhCN.labs.featureLiveStudioTitle,
              zhCN.labs.featureVoiceCompanionBotFmTitle,
            ]
          : [
              "Monthly receipts & Sunday Zine",
              "Commute briefing tear-off & Pinned live cards",
              "Live Studio & Supervisor Whip",
              "Soundscape & World Radio (Bot FM)",
            ];
      const expectedAriaNames = expectedFeatureTitles.map((featureTitle) =>
        language === "zh-CN"
          ? uxA11yW1ZhCN.uxA11yW1.openLabFeatureTarget.replace(
              "{feature}",
              featureTitle,
            )
          : `Open ${featureTitle}`,
      );

      const links = screen.getAllByRole("link");
      expect(links).toHaveLength(4);
      const ariaNames = links.map((link) => link.getAttribute("aria-label"));
      expect(ariaNames).toEqual(expectedAriaNames);
      expect(new Set(ariaNames).size).toBe(4);
      for (const link of links) {
        expect(link.textContent?.trim()).toBe(expectedVisibleLabel);
        expect(link.getAttribute("aria-label")).not.toMatch(/undefined|:\s*$/);
      }
    },
  );
});
