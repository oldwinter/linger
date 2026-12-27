import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, Suspense, type ContextType } from "react";
import {
  createMemoryRouter,
  MemoryRouter,
  Outlet,
  redirect,
  RouterProvider,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BotFmAudioEngine } from "@/features/bot-fm/audio-engine";
import { BotFmMiniBar } from "@/features/bot-fm/bot-fm-mini-bar";
import {
  enableBotFm,
  getBotFmState,
  notifyWorldRadioPlaybackActive,
  resetBotFmForTest,
  setBotFmAudioEngineLoaderForTest,
} from "@/features/bot-fm/store";
import { modeKey, silence } from "@/features/rooms/interface-mode/discovery";
import { EngineeringRouteBanner } from "@/features/rooms/interface-mode/engineering-route-banner";
import { resolveInterfaceLayoutPolicy } from "@/features/rooms/interface-mode/layout-policy";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import {
  teamHubIdentityQueryOptions,
  teamHubTenantQueryOptions,
} from "@/features/rooms/room-queries";
import { RoomShell } from "@/features/rooms/room-shell";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  getWorldRadioState,
  initWorldRadioSession,
  resetWorldRadioForTest,
  setWorldRadioAudioEngineFactoryForTest,
  toggleWorldRadioPlayback,
} from "@/features/world-radio/store";
import type { WorldRadioAudioEngine } from "@/features/world-radio/world-radio-audio-engine";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  EXPERIMENTAL_FEATURES,
  type ExperimentalFeatureId,
} from "./experimental-features";
import {
  experimentalFeaturesStorageKey,
  resetExperimentalFeaturesSessionFallback,
  setExperimentalFeatureEnabled,
} from "./experimental-features-store";
import {
  ExperimentalFeaturesProvider,
  useExperimentalFeature,
  useExperimentalFeaturesControl,
} from "./use-labs";

function createInterfaceContextValue(
  simple: boolean,
): NonNullable<ContextType<typeof InterfaceContext>> {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
    createRoom: vi.fn(),
    direct: false,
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

function IsolationProbe() {
  const studioHook = useExperimentalFeature("live-studio");
  const botFmHook = useExperimentalFeature("voice-companion-bot-fm");
  const labs = useExperimentalFeaturesControl();
  return (
    <div>
      <span data-testid="hook-live-studio">{String(studioHook)}</span>
      <span data-testid="hook-bot-fm">{String(botFmHook)}</span>
      <span data-testid="effective-live-studio">
        {String(labs.isEffectiveEnabled("live-studio"))}
      </span>
      <span data-testid="effective-bot-fm">
        {String(labs.isEffectiveEnabled("voice-companion-bot-fm"))}
      </span>
      <span data-testid="raw-live-studio">
        {String(labs.isRawEnabled("live-studio"))}
      </span>
      <span data-testid="raw-bot-fm">
        {String(labs.isRawEnabled("voice-companion-bot-fm"))}
      </span>
      <span data-testid="nav-studio">
        {String(labs.isNavItemVisible("studio"))}
      </span>
      <span data-testid="nav-briefing">
        {String(labs.isNavItemVisible("briefing"))}
      </span>
      <span data-testid="jump-studio">
        {String(labs.isJumpPlaceVisible("studio"))}
      </span>
      <span data-testid="jump-briefing">
        {String(labs.isJumpPlaceVisible("briefing"))}
      </span>
      <span data-testid="jump-radio">
        {String(labs.isJumpPlaceVisible("radio"))}
      </span>
    </div>
  );
}

async function renderRoomShellWithMode(mode: "simple" | "expert") {
  const runtime = createTestTeamHubRuntime();
  const accountId = runtime.seed.identity.account.id;
  const tenantId = runtime.seed.tenant.id;

  window.localStorage.setItem(
    modeKey(accountId),
    JSON.stringify(silence(mode)),
  );
  window.localStorage.setItem(
    experimentalFeaturesStorageKey(accountId),
    JSON.stringify({
      version: 1,
      enabled: {
        "live-studio": true,
        "voice-companion-bot-fm": true,
      },
    }),
  );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await Promise.all([
    queryClient.ensureQueryData(teamHubIdentityQueryOptions(runtime.client)),
    queryClient.ensureQueryData(
      teamHubTenantQueryOptions(runtime.client, tenantId),
    ),
  ]);

  const initialEntry = `/t/${tenantId}/rooms/room-all/chat`;
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId",
        element: <RoomShell />,
        children: [{ path: "*", element: <p>Workspace content</p> }],
      },
    ],
    { initialEntries: [initialEntry] },
  );

  const view = render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={<p>Loading</p>}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );

  await screen.findByRole(
    "button",
    { name: "Open Room navigation" },
    { timeout: 10_000 },
  );

  return { accountId, queryClient, router, tenantId, unmount: view.unmount };
}

function createSpyWorldRadioEngine() {
  const playStream = vi.fn<WorldRadioAudioEngine["playStream"]>(
    async () => true,
  );
  const stop = vi.fn<WorldRadioAudioEngine["stop"]>();
  const pause = vi.fn<WorldRadioAudioEngine["pause"]>();
  const engine: WorldRadioAudioEngine = {
    captureRecentWavBase64: () => null,
    clearVolatileBuffer: vi.fn(),
    duck: vi.fn(),
    fadeOutAndPause: vi.fn(async () => undefined),
    getRecentBufferFillRatio: () => 0,
    getSpectrum4: () => [0, 0, 0, 0],
    getStatus: () => "playing",
    pause,
    playCalmChime: vi.fn(),
    playDetentClick: vi.fn(),
    playStream,
    playTuningStatic: vi.fn(),
    playVoiceDrop: vi.fn(async () => true),
    resume: vi.fn(async () => true),
    setDuckFactor: vi.fn(),
    setMuted: vi.fn(),
    setVolume: vi.fn(),
    stop,
    suspendSync: vi.fn(),
    unduck: vi.fn(),
  };
  return { engine, pause, playStream, stop };
}

function createSpyBotFmEngine() {
  const start = vi.fn<BotFmAudioEngine["start"]>(async () => "playing");
  const stop = vi.fn<BotFmAudioEngine["stop"]>();
  const engine: BotFmAudioEngine = {
    getStatus: () => "playing",
    playEarcon: vi.fn<BotFmAudioEngine["playEarcon"]>(async () => "playing"),
    playVoiceDrop: vi.fn<BotFmAudioEngine["playVoiceDrop"]>(async () => true),
    resume: vi.fn<BotFmAudioEngine["resume"]>(async () => "playing"),
    start,
    stop,
    updateConfig: vi.fn(),
  };
  return { engine, start, stop };
}

describe("Strict Everyday Mode Labs isolation (Arch Cut 2, #965)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetExperimentalFeaturesSessionFallback();
    resetWorldRadioForTest();
    setWorldRadioAudioEngineFactoryForTest(null);
    setBotFmAudioEngineLoaderForTest(null);
    resetBotFmForTest();
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    resetExperimentalFeaturesSessionFallback();
    resetWorldRadioForTest();
    setWorldRadioAudioEngineFactoryForTest(null);
    setBotFmAudioEngineLoaderForTest(null);
    resetBotFmForTest();
    vi.restoreAllMocks();
  });

  it("marks every EXPERIMENTAL_FEATURES definition with allowInSimpleMode === false", () => {
    expect(EXPERIMENTAL_FEATURES.length).toBeGreaterThan(0);
    for (const def of EXPERIMENTAL_FEATURES) {
      expect(
        def.allowInSimpleMode,
        `expected ${def.id} to enforce allowInSimpleMode === false`,
      ).toBe(false);
    }
  });

  it("sets EVERYDAY_POLICY.allowEverydayLabsEntries === false while Engineering keeps Labs opt-in enabled", () => {
    expect(
      resolveInterfaceLayoutPolicy("simple").allowEverydayLabsEntries,
    ).toBe(false);
    expect(
      resolveInterfaceLayoutPolicy("expert").allowEverydayLabsEntries,
    ).toBe(true);
  });

  it("disables live-studio and voice-companion-bot-fm across hooks, nav, jump, and BotFmMiniBar in Everyday Mode under StrictMode even when persisted enabled", async () => {
    const accountId = "acct_cut2_isolation";
    const enabledIds: readonly ExperimentalFeatureId[] = [
      "live-studio",
      "voice-companion-bot-fm",
    ];
    for (const id of enabledIds) {
      setExperimentalFeatureEnabled(accountId, id, true);
    }

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const renderTree = (simple: boolean) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/room-all/chat"]}
          >
            <InterfaceContext value={createInterfaceContextValue(simple)}>
              <ExperimentalFeaturesProvider accountId={accountId}>
                <IsolationProbe />
                <BotFmMiniBar tenantId="tenant-northstar" />
              </ExperimentalFeaturesProvider>
            </InterfaceContext>
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>
    );

    // Engineering Mode: both Labs, nav items, jump places, and BotFmMiniBar are active.
    const { rerender } = render(renderTree(false));
    act(() => {
      notifyWorldRadioPlaybackActive(true);
    });
    expect(screen.getByTestId("hook-live-studio").textContent).toBe("true");
    expect(screen.getByTestId("hook-bot-fm").textContent).toBe("true");
    expect(screen.getByTestId("effective-live-studio").textContent).toBe(
      "true",
    );
    expect(screen.getByTestId("effective-bot-fm").textContent).toBe("true");
    expect(screen.getByTestId("nav-studio").textContent).toBe("true");
    expect(screen.getByTestId("nav-briefing").textContent).toBe("true");
    expect(screen.getByTestId("jump-studio").textContent).toBe("true");
    expect(screen.getByTestId("jump-briefing").textContent).toBe("true");
    expect(screen.getByTestId("jump-radio").textContent).toBe("true");
    await waitFor(() => {
      expect(screen.getByTestId("bot-fm-mini-bar")).toBeVisible();
    });

    // Switch to Everyday Mode: raw flags stay persisted, effective hooks/nav/jump/bar all shut off.
    rerender(renderTree(true));
    expect(screen.getByTestId("raw-live-studio").textContent).toBe("true");
    expect(screen.getByTestId("raw-bot-fm").textContent).toBe("true");
    expect(screen.getByTestId("hook-live-studio").textContent).toBe("false");
    expect(screen.getByTestId("hook-bot-fm").textContent).toBe("false");
    expect(screen.getByTestId("effective-live-studio").textContent).toBe(
      "false",
    );
    expect(screen.getByTestId("effective-bot-fm").textContent).toBe("false");
    expect(screen.getByTestId("nav-studio").textContent).toBe("false");
    expect(screen.getByTestId("nav-briefing").textContent).toBe("false");
    expect(screen.getByTestId("jump-studio").textContent).toBe("false");
    expect(screen.getByTestId("jump-briefing").textContent).toBe("false");
    expect(screen.getByTestId("jump-radio").textContent).toBe("false");
    await waitFor(() => {
      expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();
    });
    expect(getBotFmState().worldRadioActive).toBe(false);

    // Even if playback signals fire while in Everyday Mode, BotFmMiniBar remains strictly unmounted.
    act(() => {
      notifyWorldRadioPlaybackActive(true);
    });
    expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();

    // Switch back to Engineering Mode: persisted Labs preferences restore cleanly.
    rerender(renderTree(false));
    act(() => {
      notifyWorldRadioPlaybackActive(true);
    });
    expect(screen.getByTestId("hook-live-studio").textContent).toBe("true");
    expect(screen.getByTestId("hook-bot-fm").textContent).toBe("true");
    expect(screen.getByTestId("nav-studio").textContent).toBe("true");
    expect(screen.getByTestId("jump-radio").textContent).toBe("true");
    await waitFor(() => {
      expect(screen.getByTestId("bot-fm-mini-bar")).toBeVisible();
    });
    queryClient.clear();
  });

  it("treats Cmd+Shift+O and Ctrl+Shift+O as strict no-ops in RoomShell Everyday Mode while keeping them active in Engineering Mode", async () => {
    // 1. Everyday Mode with live-studio: true persisted -> zero preventDefault, zero navigation.
    const everyday = await renderRoomShellWithMode("simple");
    try {
      const initialPath = everyday.router.state.location.pathname;
      const metaAllowed = fireEvent.keyDown(window, {
        key: "O",
        metaKey: true,
        shiftKey: true,
      });
      const ctrlAllowed = fireEvent.keyDown(window, {
        key: "o",
        ctrlKey: true,
        shiftKey: true,
      });
      expect(metaAllowed).toBe(true);
      expect(ctrlAllowed).toBe(true);
      expect(everyday.router.state.location.pathname).toBe(initialPath);
      expect(everyday.router.state.location.hash).toBe("");
    } finally {
      everyday.unmount();
      everyday.queryClient.clear();
    }

    // 2. Engineering Mode with live-studio: true persisted -> Cmd+Shift+O opens /studio#tower and toggles to /studio.
    const engineering = await renderRoomShellWithMode("expert");
    try {
      const metaAllowed = fireEvent.keyDown(window, {
        key: "O",
        metaKey: true,
        shiftKey: true,
      });
      expect(metaAllowed).toBe(false);
      await waitFor(() => {
        expect(engineering.router.state.location.pathname).toBe(
          `/t/${engineering.tenantId}/studio`,
        );
        expect(engineering.router.state.location.hash).toBe("#tower");
      });

      const ctrlAllowed = fireEvent.keyDown(window, {
        key: "o",
        ctrlKey: true,
        shiftKey: true,
      });
      expect(ctrlAllowed).toBe(false);
      await waitFor(() => {
        expect(engineering.router.state.location.pathname).toBe(
          `/t/${engineering.tenantId}/studio`,
        );
        expect(engineering.router.state.location.hash).toBe("");
      });
    } finally {
      engineering.unmount();
      engineering.queryClient.clear();
    }
  });

  it("resets active World Radio and Bot FM audio when leaving /radio or /briefing back to chat in Everyday Mode under StrictMode (P2-1)", async () => {
    const accountId = "acct_p2_1_route_exit";
    setExperimentalFeatureEnabled(accountId, "voice-companion-bot-fm", true);

    // 1. Direct-linked /radio in Everyday Mode: StrictMode mount preserves playback while on /radio,
    //    and navigating back to chat stops World Radio so zero invisible audio remains.
    const radioSpy = createSpyWorldRadioEngine();
    setWorldRadioAudioEngineFactoryForTest(() => radioSpy.engine);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const radioRouter = createMemoryRouter(
      [
        {
          element: (
            <>
              <Outlet />
              <BotFmMiniBar tenantId="tenant-northstar" />
            </>
          ),
          path: "/t/:tenantId",
          children: [
            {
              element: <div data-testid="radio-page">Radio</div>,
              path: "radio",
            },
            {
              element: <div data-testid="briefing-page">Briefing</div>,
              path: "briefing",
            },
            {
              element: <div data-testid="chat-page">Chat</div>,
              path: "rooms/:roomId/chat",
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/radio"] },
    );

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <InterfaceContext value={createInterfaceContextValue(true)}>
            <ExperimentalFeaturesProvider accountId={accountId}>
              <RouterProvider router={radioRouter} />
            </ExperimentalFeaturesProvider>
          </InterfaceContext>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByTestId("radio-page")).toBeVisible();
    expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();

    // Start World Radio playback on /radio (mirrors WorldRadioPage mounting in Everyday Mode).
    await act(async () => {
      initWorldRadioSession({ accountId, labEnabled: true });
      await toggleWorldRadioPlayback();
    });
    expect(radioSpy.playStream).toHaveBeenCalledTimes(1);
    expect(radioSpy.stop).not.toHaveBeenCalled();
    expect(getWorldRadioState().playbackStatus).toBe("playing");

    // Navigate back to Everyday chat -> BotFmMiniBar resets session and stops audio engine.
    await act(async () => {
      await radioRouter.navigate("/t/tenant-northstar/rooms/room-all/chat");
    });
    expect(await screen.findByTestId("chat-page")).toBeVisible();
    await waitFor(() => {
      expect(radioSpy.stop).toHaveBeenCalled();
      expect(getWorldRadioState().playbackStatus).toBe("off");
      expect(getWorldRadioState().hasActiveSession).toBe(false);
      expect(getBotFmState().worldRadioActive).toBe(false);
    });
    expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();

    // 2. Direct-linked /briefing in Everyday Mode: Bot FM plays on /briefing and stops upon returning to chat.
    const botFmSpy = createSpyBotFmEngine();
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => botFmSpy.engine,
    }));

    await act(async () => {
      await radioRouter.navigate("/t/tenant-northstar/briefing");
    });
    expect(await screen.findByTestId("briefing-page")).toBeVisible();
    await act(async () => {
      await enableBotFm();
    });
    expect(botFmSpy.start).toHaveBeenCalledTimes(1);
    expect(botFmSpy.stop).not.toHaveBeenCalled();
    expect(getBotFmState().enabled).toBe(true);

    await act(async () => {
      await radioRouter.navigate("/t/tenant-northstar/rooms/room-all/chat");
    });
    expect(await screen.findByTestId("chat-page")).toBeVisible();
    await waitFor(() => {
      expect(botFmSpy.stop).toHaveBeenCalled();
      expect(getBotFmState().enabled).toBe(false);
      expect(getBotFmState().audioStatus).toBe("off");
    });
    expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();

    view.unmount();
    queryClient.clear();
  });

  it("cancels in-flight linger:world-radio-toggle and linger:world-radio-roam imports when switching to Everyday Mode under StrictMode (P2-2)", async () => {
    const accountId = "acct_p2_2_import_race";
    setExperimentalFeatureEnabled(accountId, "voice-companion-bot-fm", true);

    const radioSpy = createSpyWorldRadioEngine();
    setWorldRadioAudioEngineFactoryForTest(() => radioSpy.engine);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const renderTree = (simple: boolean) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/room-all/chat"]}
          >
            <InterfaceContext value={createInterfaceContextValue(simple)}>
              <ExperimentalFeaturesProvider accountId={accountId}>
                <BotFmMiniBar tenantId="tenant-northstar" />
              </ExperimentalFeaturesProvider>
            </InterfaceContext>
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>
    );

    const { rerender, unmount } = render(renderTree(false));
    // Allow BotFmMiniBarActive's initial initWorldRadioSession dynamic import to settle.
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(radioSpy.playStream).not.toHaveBeenCalled();

    // Dispatch both quick-command events synchronously and switch to Everyday Mode
    // before the dynamic import("@/features/world-radio/store").then(...) microtasks resolve.
    act(() => {
      window.dispatchEvent(new CustomEvent("linger:world-radio-toggle"));
      window.dispatchEvent(new CustomEvent("linger:world-radio-roam"));
      rerender(renderTree(true));
    });

    // Flush microtasks and timers to ensure cancelled callbacks never start invisible playback.
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(radioSpy.playStream).not.toHaveBeenCalled();
    expect(getWorldRadioState().playbackStatus).toBe("off");
    expect(getBotFmState().worldRadioActive).toBe(false);
    expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();

    unmount();
    queryClient.clear();
  });

  it("shows EngineeringRouteBanner after real /apps/webhooks -> /apps?tab=webhooks redirect and for ?category=webhooks while keeping plain /apps clean under StrictMode (P2-3)", async () => {
    const router = createMemoryRouter(
      [
        {
          element: (
            <>
              <EngineeringRouteBanner tenantId="tenant-northstar" />
              <Outlet />
            </>
          ),
          path: "/t/:tenantId",
          children: [
            { element: <div data-testid="apps-body">Apps</div>, path: "apps" },
            {
              loader: ({ params }) =>
                redirect(`/t/${params.tenantId}/apps?tab=webhooks`),
              path: "apps/webhooks",
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/apps"] },
    );

    const view = render(
      <StrictMode>
        <InterfaceContext value={createInterfaceContextValue(true)}>
          <RouterProvider router={router} />
        </InterfaceContext>
      </StrictMode>,
    );

    expect(await screen.findByTestId("apps-body")).toBeVisible();
    expect(screen.queryByTestId("engineering-route-banner")).toBeNull();

    await act(async () => {
      await router.navigate("/t/tenant-northstar/apps?tab=connectors");
    });
    expect(screen.queryByTestId("engineering-route-banner")).toBeNull();

    await act(async () => {
      await router.navigate("/t/tenant-northstar/apps/webhooks");
    });
    expect(router.state.location.pathname).toBe("/t/tenant-northstar/apps");
    expect(router.state.location.search).toBe("?tab=webhooks");
    expect(await screen.findByTestId("engineering-route-banner")).toBeVisible();

    await act(async () => {
      await router.navigate("/t/tenant-northstar/apps?category=webhooks");
    });
    expect(await screen.findByTestId("engineering-route-banner")).toBeVisible();

    view.unmount();
  });
});
