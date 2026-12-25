import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OpenKitchenExpandedModal } from "../open-kitchen-expanded-modal";
import { OpenKitchenSessionsSection } from "../open-kitchen-sessions-section";
import { resetOpenKitchenStoreForTests } from "../open-kitchen-store";
import type {
  OpenKitchenBridgeApi,
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
  OpenKitchenWindow,
  WatchPipBridgeApi,
  WatchPipDesktopState,
} from "../open-kitchen-types";
import { OpenKitchenViewportCard } from "../open-kitchen-viewport";

function makeSession(
  overrides: Partial<OpenKitchenSessionView> = {},
): OpenKitchenSessionView {
  return {
    sessionId: "ok-web-1",
    agentId: "agent-1",
    roomId: "room-1",
    state: "browsing",
    pageTitle: "GitHub Dashboard",
    displayUrl: "https://github.com/dashboard",
    domain: "github.com",
    stepKind: "click",
    stepSummary: "Clicking Pull requests",
    frameSeq: 1,
    frameDataUrl:
      "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS",
    frameWidth: 1280,
    frameHeight: 800,
    canTakeOver: true,
    interactive: false,
    isolated: true,
    updatedAt: "2026-12-26T00:00:00Z",
    ...overrides,
  };
}

function makeSnapshot(
  sessions: readonly OpenKitchenSessionView[],
): OpenKitchenSnapshot {
  return {
    available: true,
    packInstalled: true,
    airgapEnabled: false,
    activeSessionId: sessions[0]?.sessionId,
    sessions,
    updatedAt: "2026-12-26T00:00:00Z",
  };
}

function installDesktopBridges(options?: {
  readonly watchPipState?: Partial<WatchPipDesktopState>;
  readonly omitWatchPip?: boolean;
}) {
  let state: WatchPipDesktopState = {
    supported: true,
    visible: false,
    activeCount: 1,
    preferences: {
      autoShow: true,
      alwaysOnTop: true,
      hideInFullscreen: false,
      contentProtection: true,
    },
    hasCustomBounds: false,
    ...options?.watchPipState,
  };
  let listener: ((next: WatchPipDesktopState) => void) | null = null;

  const watchPip: WatchPipBridgeApi = {
    getState: vi.fn(async () => state),
    updatePreferences: vi.fn(async (patch) => {
      state = {
        ...state,
        preferences: {
          ...state.preferences,
          ...patch,
        },
      };
      listener?.(state);
      return state;
    }),
    open: vi.fn(async () => ({ ok: true, state: { ...state, visible: true } })),
    close: vi.fn(async () => ({
      ok: true,
      state: { ...state, visible: false },
    })),
    resetPosition: vi.fn(async () => {
      state = { ...state, hasCustomBounds: false };
      listener?.(state);
      return state;
    }),
    setExpandedModalSession: vi.fn(async () => undefined),
    onState: vi.fn((cb) => {
      listener = cb;
      return () => {
        if (listener === cb) listener = null;
      };
    }),
  };

  const snap = makeSnapshot([makeSession()]);
  const openKitchen: OpenKitchenBridgeApi = {
    getState: vi.fn(async () => snap),
    subscribe: vi.fn((cb) => {
      cb(snap);
      return () => {};
    }),
    setWatching: vi.fn(async () => ({ ok: true, snapshot: snap })),
    startTakeover: vi.fn(async () => ({ ok: true, snapshot: snap })),
    resumeTakeover: vi.fn(async () => ({ ok: true, snapshot: snap })),
    sendTakeoverInput: vi.fn(async () => ({ ok: true, snapshot: snap })),
    stopSession: vi.fn(async () => ({ ok: true, snapshot: snap })),
    listProfileSites: vi.fn(async () => ({
      profileIsolated: true,
      sites: [],
    })),
    clearSiteSession: vi.fn(async () => ({ ok: true })),
    clearAllSessions: vi.fn(async () => ({ ok: true })),
  };

  (window as OpenKitchenWindow).lingerDesktop = {
    openKitchen,
    ...(options?.omitWatchPip ? {} : { watchPip }),
  };

  return { openKitchen, watchPip };
}

describe("Watch PiP Web controls (Alma A9 Phase 1)", () => {
  afterEach(() => {
    cleanup();
    resetOpenKitchenStoreForTests();
    delete (window as OpenKitchenWindow).lingerDesktop;
  });

  it("renders Watch in PiP button on active Open Kitchen viewport card and hides it when desktop bridge is absent", async () => {
    const { watchPip } = installDesktopBridges();
    const { rerender } = render(
      <OpenKitchenViewportCard
        airgapEnabled={false}
        session={makeSession()}
        variant="dock"
      />,
    );

    const popOut = screen.getByTestId("open-kitchen-popout-pip");
    fireEvent.click(popOut);
    await waitFor(() => {
      expect(watchPip.open).toHaveBeenCalledWith("ok-web-1");
    });

    // Plain web browser without watchPip bridge renders no pop-out button
    delete (window as OpenKitchenWindow).lingerDesktop;
    rerender(
      <OpenKitchenViewportCard
        airgapEnabled={false}
        session={makeSession()}
        variant="dock"
      />,
    );
    expect(screen.queryByTestId("open-kitchen-popout-pip")).toBeNull();
  });

  it("suppresses auto-PiP while expanded modal is open and supports Minimize to PiP", async () => {
    const { watchPip } = installDesktopBridges();
    const onClose = vi.fn();
    const { unmount } = render(
      <OpenKitchenExpandedModal
        airgapEnabled={false}
        onClose={onClose}
        session={makeSession()}
      />,
    );

    expect(watchPip.setExpandedModalSession).toHaveBeenCalledWith("ok-web-1");

    const minimizeBtn = screen.getByTestId("open-kitchen-minimize-to-pip");
    fireEvent.click(minimizeBtn);
    await waitFor(() => {
      expect(watchPip.open).toHaveBeenCalledWith("ok-web-1");
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    unmount();
    expect(watchPip.setExpandedModalSession).toHaveBeenLastCalledWith(null);
  });

  it("renders Watch PiP preferences inside OpenKitchenSessionsSection and updates toggles + reset position", async () => {
    const { watchPip } = installDesktopBridges();
    render(<OpenKitchenSessionsSection />);

    const card = await screen.findByTestId("watch-pip-preferences-card");
    expect(card).toBeTruthy();

    const autoShow = screen.getByTestId<HTMLInputElement>(
      "watch-pip-toggle-auto-show",
    );
    expect(autoShow.checked).toBe(true);
    fireEvent.click(autoShow);
    await waitFor(() => {
      expect(watchPip.updatePreferences).toHaveBeenCalledWith({
        autoShow: false,
      });
    });

    const alwaysOnTop = screen.getByTestId("watch-pip-toggle-always-on-top");
    fireEvent.click(alwaysOnTop);
    await waitFor(() => {
      expect(watchPip.updatePreferences).toHaveBeenCalledWith({
        alwaysOnTop: false,
      });
    });

    const hideFullscreen = screen.getByTestId(
      "watch-pip-toggle-hide-fullscreen",
    );
    fireEvent.click(hideFullscreen);
    await waitFor(() => {
      expect(watchPip.updatePreferences).toHaveBeenCalledWith({
        hideInFullscreen: true,
      });
    });

    const contentProtection = screen.getByTestId(
      "watch-pip-toggle-content-protection",
    );
    fireEvent.click(contentProtection);
    await waitFor(() => {
      expect(watchPip.updatePreferences).toHaveBeenCalledWith({
        contentProtection: false,
      });
    });

    fireEvent.click(screen.getByTestId("watch-pip-reset-position"));
    await waitFor(() => {
      expect(watchPip.resetPosition).toHaveBeenCalledTimes(1);
    });
  });

  it("hides Watch PiP preferences card in compact mode or when watchPip is unsupported", async () => {
    installDesktopBridges({ watchPipState: { supported: false } });
    const { rerender } = render(<OpenKitchenSessionsSection />);
    await waitFor(() => {
      expect(screen.queryByTestId("watch-pip-preferences-card")).toBeNull();
    });

    installDesktopBridges({ watchPipState: { supported: true } });
    rerender(<OpenKitchenSessionsSection compact />);
    expect(screen.queryByTestId("watch-pip-preferences-card")).toBeNull();
  });
});
