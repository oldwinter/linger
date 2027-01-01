import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OpenKitchenSessionsSection } from "./open-kitchen-sessions-section";
import {
  resetOpenKitchenStoreForTests,
  selectOpenKitchenSession,
} from "./open-kitchen-store";
import type {
  OpenKitchenBridgeApi,
  OpenKitchenProfileSite,
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
  OpenKitchenWindow,
} from "./open-kitchen-types";
import { OpenKitchenInlineViewport } from "./open-kitchen-viewport";

function makeSession(
  overrides: Partial<OpenKitchenSessionView> = {},
): OpenKitchenSessionView {
  return {
    sessionId: "op-open-kitchen-1",
    agentId: "agent-1",
    roomId: "room-1",
    runRef: "run-1",
    state: "browsing",
    pageTitle: "GitHub Dashboard",
    displayUrl: "https://github.com/dashboard",
    domain: "github.com",
    stepKind: "click",
    stepSummary: "Clicking Sign in",
    cursor: {
      x: 640,
      y: 320,
      viewportWidth: 1280,
      viewportHeight: 800,
      action: "click",
      label: "Sign in",
      seq: 2,
    },
    frameSeq: 1,
    frameDataUrl: "data:image/jpeg;base64,/9j/2Q==",
    frameWidth: 1280,
    frameHeight: 800,
    canTakeOver: true,
    interactive: false,
    isolated: true,
    updatedAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

function makeSnapshot(
  sessions: readonly OpenKitchenSessionView[],
  overrides: Partial<OpenKitchenSnapshot> = {},
): OpenKitchenSnapshot {
  return {
    available: true,
    packInstalled: true,
    airgapEnabled: false,
    activeSessionId: sessions[0]?.sessionId,
    sessions,
    updatedAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

function installMockDesktopOpenKitchen(
  initial: OpenKitchenSnapshot,
  extra?: Partial<OpenKitchenBridgeApi>,
) {
  let subscriber: ((snap: OpenKitchenSnapshot) => void) | null = null;
  let current = initial;

  const bridge: OpenKitchenBridgeApi = {
    getState: vi.fn(async () => current),
    subscribe: vi.fn((cb) => {
      subscriber = cb;
      cb(current);
      return () => {
        if (subscriber === cb) subscriber = null;
      };
    }),
    setWatching: vi.fn(async () => ({ ok: true, snapshot: current })),
    startTakeover: vi.fn(async (sessionId) => {
      current = {
        ...current,
        sessions: current.sessions.map((s) =>
          s.sessionId === sessionId
            ? {
                ...s,
                state: "user_taking_over" as const,
                interactive: true,
                canTakeOver: false,
              }
            : s,
        ),
      };
      subscriber?.(current);
      return { ok: true, snapshot: current };
    }),
    resumeTakeover: vi.fn(async (sessionId) => {
      current = {
        ...current,
        sessions: current.sessions.map((s) =>
          s.sessionId === sessionId
            ? {
                ...s,
                state: "browsing" as const,
                blocker: undefined,
                interactive: false,
                canTakeOver: true,
              }
            : s,
        ),
      };
      subscriber?.(current);
      return { ok: true, snapshot: current };
    }),
    sendTakeoverInput: vi.fn(async () => ({ ok: true, snapshot: current })),
    stopSession: vi.fn(async (sessionId) => {
      current = {
        ...current,
        sessions: current.sessions.map((s) =>
          s.sessionId === sessionId
            ? {
                ...s,
                state: "stopped" as const,
                frameDataUrl: undefined,
                interactive: false,
                canTakeOver: false,
              }
            : s,
        ),
      };
      subscriber?.(current);
      return { ok: true, snapshot: current };
    }),
    listProfileSites: vi.fn(async () => ({
      profileIsolated: true,
      sites: [
        {
          domain: "github.com",
          origin: "https://github.com",
          lastVisitedAt: "2026-12-15T00:00:00Z",
          cookieCount: 4,
          activeSession: true,
        },
        {
          domain: "example.org",
          origin: "https://example.org",
          lastVisitedAt: "2026-12-14T23:00:00Z",
          cookieCount: 2,
          activeSession: false,
        },
      ],
    })),
    clearSiteSession: vi.fn(async (domain) => ({
      ok: true,
      profileSites: {
        profileIsolated: true,
        sites:
          domain === "github.com"
            ? [
                {
                  domain: "example.org",
                  origin: "https://example.org",
                  lastVisitedAt: "2026-12-14T23:00:00Z",
                  cookieCount: 2,
                  activeSession: false,
                },
              ]
            : [],
      },
    })),
    clearAllSessions: vi.fn(async () => ({
      ok: true,
      profileSites: { profileIsolated: true, sites: [] },
    })),
    ...extra,
  };

  const optionalPacks = {
    previewInstall: vi.fn(async () => ({
      sizeBytes: 42 * 1024 * 1024,
      primaryDomain: "github.com",
      version: "1.0.0",
    })),
    install: vi.fn(async () => ({ state: "installed" as const })),
  };

  (window as OpenKitchenWindow).lingerDesktop = {
    openKitchen: bridge,
    optionalPacks,
  };
  return {
    bridge,
    optionalPacks,
    push: (next: OpenKitchenSnapshot) => {
      current = next;
      subscriber?.(next);
    },
  };
}

afterEach(() => {
  resetOpenKitchenStoreForTests();
  delete (window as OpenKitchenWindow).lingerDesktop;
});

describe("Open Kitchen live viewport and Take Over loop", () => {
  it("renders nothing cleanly when desktop bridge is absent", () => {
    const { container } = render(
      <>
        <OpenKitchenInlineViewport roomId="room-1" variant="dock" />
        <OpenKitchenSessionsSection />
      </>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it.each(["navigate", "vault_fill"])(
    "preserves a preview only within one environment and isolation mode on %s",
    async (stepKind) => {
      const initial = makeSession({ browserEnvId: "first" });
      const { push } = installMockDesktopOpenKitchen(makeSnapshot([initial]));
      render(<OpenKitchenInlineViewport roomId="room-1" variant="dock" />);
      const preview = await screen.findByTestId("open-kitchen-pip-expand");
      const image = () => preview.querySelector("img");
      const update = (changes: Partial<OpenKitchenSessionView>) => {
        act(() =>
          push(
            makeSnapshot([{ ...initial, frameDataUrl: undefined, ...changes }]),
          ),
        );
      };
      update({ browserEnvColor: "blue" });
      expect(image()?.getAttribute("src")).toBe(initial.frameDataUrl);
      update({ browserEnvId: "second", stepKind });
      expect(image()).toBeNull();
      update({});
      expect(image()).toBeNull();
      update({ frameSeq: 2, frameDataUrl: initial.frameDataUrl });
      expect(image()).not.toBeNull();
      update({ frameSeq: 2, isolated: false });
      expect(image()).toBeNull();
    },
  );

  it("renders Raycast PiP viewport with sanitized domain, cursor highlight, expand modal, and red emergency Stop", async () => {
    const onEmergencyStop = vi.fn();
    const { bridge } = installMockDesktopOpenKitchen(
      makeSnapshot([makeSession()]),
    );

    render(
      <OpenKitchenInlineViewport
        onEmergencyStop={onEmergencyStop}
        roomId="room-1"
        runRef="run-1"
        variant="dock"
      />,
    );

    expect(await screen.findByTestId("open-kitchen-viewport")).toBeVisible();
    expect(screen.getByTestId("open-kitchen-domain")).toHaveTextContent(
      "github.com",
    );
    expect(screen.getByTestId("open-kitchen-step-summary")).toHaveTextContent(
      "Clicking Sign in",
    );
    expect(
      screen.getByTestId("open-kitchen-cursor-highlight"),
    ).toBeInTheDocument();

    // Clicking the PiP opens the expanded modal and enables watching.
    fireEvent.click(screen.getByTestId("open-kitchen-pip-expand"));
    expect(
      await screen.findByTestId("open-kitchen-expanded-modal"),
    ).toBeVisible();
    await waitFor(() => {
      expect(bridge.setWatching).toHaveBeenCalledWith(
        "op-open-kitchen-1",
        true,
      );
    });

    // Clicking red emergency Stop immediately stops the browser session & room run.
    fireEvent.click(screen.getByTestId("open-kitchen-modal-emergency-stop"));
    await waitFor(() => {
      expect(bridge.stopSession).toHaveBeenCalledWith("op-open-kitchen-1");
      expect(onEmergencyStop).toHaveBeenCalledTimes(1);
    });
  });

  it("runs the complete CAPTCHA Take Over -> Interactive Input -> Hand Back loop without bypassing checks", async () => {
    const { bridge } = installMockDesktopOpenKitchen(
      makeSnapshot([
        makeSession({
          state: "needs_takeover",
          stepKind: "takeover",
          stepSummary: "Needs you to complete verification on shop.example.com",
          domain: "shop.example.com",
          displayUrl: "https://shop.example.com/checkout",
          blocker: {
            kind: "captcha",
            domain: "shop.example.com",
            displayUrl: "https://shop.example.com/checkout",
            reasonCode: "captcha:cloudflare",
            detectedAt: "2026-12-15T00:00:00Z",
          },
        }),
      ]),
    );

    render(<OpenKitchenInlineViewport roomId="room-1" variant="panel" />);

    const takeoverCard = await screen.findByTestId(
      "open-kitchen-takeover-card",
    );
    expect(takeoverCard).toHaveTextContent("Needs your hand for one step");
    expect(takeoverCard).toHaveTextContent(
      "LingerX never bypasses verification checks",
    );

    // Click "Take over" -> switches to user_taking_over & opens interactive modal.
    fireEvent.click(screen.getByTestId("open-kitchen-takeover-start"));
    await waitFor(() => {
      expect(bridge.startTakeover).toHaveBeenCalledWith("op-open-kitchen-1");
    });

    // Interactive stage forwards clicks and quick-type input to isolated browser.
    const stage = await screen.findByTestId("open-kitchen-interactive-stage");
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 640,
      bottom: 400,
      width: 640,
      height: 400,
      toJSON: () => ({}),
    });
    fireEvent.click(stage, { clientX: 320, clientY: 200 });
    await waitFor(() => {
      expect(bridge.sendTakeoverInput).toHaveBeenCalledWith(
        "op-open-kitchen-1",
        expect.objectContaining({ type: "click", x: 640, y: 400 }),
      );
    });

    // Click "Done, hand back" -> resumes assistant seamlessly.
    fireEvent.click(screen.getByTestId("open-kitchen-modal-handback"));
    await waitFor(() => {
      expect(bridge.resumeTakeover).toHaveBeenCalledWith("op-open-kitchen-1");
    });
  });

  it("shows Slim on-demand install card when optional browser pack is absent", async () => {
    const { optionalPacks } = installMockDesktopOpenKitchen(
      makeSnapshot(
        [
          makeSession({
            state: "pack_required",
            frameDataUrl: undefined,
          }),
        ],
        { packInstalled: false, packState: "not-installed" },
      ),
    );

    render(<OpenKitchenInlineViewport roomId="room-1" variant="dock" />);

    expect(
      await screen.findByTestId("open-kitchen-pack-required-card"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: /Install browser pack/i }),
    );
    const confirmBtn = await screen.findByRole("button", {
      name: /Confirm download \(42\.0 MB\)/i,
    });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(optionalPacks.install).toHaveBeenCalledWith("computer-use", true);
    });
  });

  it("shows clear Flight Mode notice when external browsing is blocked", async () => {
    installMockDesktopOpenKitchen(
      makeSnapshot(
        [
          makeSession({
            state: "airgap_blocked",
            frameDataUrl: undefined,
          }),
        ],
        { airgapEnabled: true },
      ),
    );

    render(<OpenKitchenInlineViewport roomId="room-1" variant="panel" />);

    const card = await screen.findByTestId("open-kitchen-airgap-blocked-card");
    expect(card).toHaveTextContent("External browsing paused in Flight Mode");
  });

  it("manages isolated browser profile logins: sign out one site and clear all with inline confirmation", async () => {
    const { bridge } = installMockDesktopOpenKitchen(makeSnapshot([]));

    render(<OpenKitchenSessionsSection />);

    expect(await screen.findByText("github.com")).toBeVisible();
    expect(screen.getByText("example.org")).toBeVisible();

    expect(
      screen.getByRole("button", { name: "Sign out: example.org" }),
    ).toHaveTextContent("Sign out");
    fireEvent.click(
      screen.getByRole("button", { name: "Sign out: github.com" }),
    );
    await waitFor(() => {
      expect(bridge.clearSiteSession).toHaveBeenCalledWith("github.com");
    });
    await waitFor(() => {
      expect(screen.queryByText("github.com")).not.toBeInTheDocument();
    });
    expect(screen.getByText("example.org")).toBeVisible();

    // Clear all uses inline confirmation before clearing.
    fireEvent.click(
      screen.getByRole("button", { name: /Clear all browsing sessions/i }),
    );
    expect(bridge.clearAllSessions).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: /Clear all sessions/i }),
    );
    await waitFor(() => {
      expect(bridge.clearAllSessions).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText("No saved website sessions yet."),
    ).toBeVisible();
  });

  it("selectOpenKitchenSession matches scoped room/run and surfaces urgent takeover", () => {
    const takeover = makeSession({
      sessionId: "s-urgent",
      roomId: "room-other",
      runRef: "run-other",
      state: "needs_takeover",
    });
    const normal = makeSession({
      sessionId: "s-normal",
      roomId: "room-1",
      runRef: "run-1",
      state: "browsing",
    });
    const snap = makeSnapshot([takeover, normal]);
    expect(
      selectOpenKitchenSession(snap, { roomId: "room-1", runRef: "run-1" })
        ?.sessionId,
    ).toBe("s-normal");
    expect(
      selectOpenKitchenSession(snap, { roomId: "room-unmatched" })?.sessionId,
    ).toBe("s-urgent");
  });

  it("handles IPC sessions: null, sites: [null], and strips non-data:image frameDataUrl (#1516)", async () => {
    expect(
      selectOpenKitchenSession(
        {
          available: true,
          packInstalled: true,
          airgapEnabled: false,
          sessions: null as unknown as OpenKitchenSnapshot["sessions"],
          updatedAt: "2026-12-15T00:00:00Z",
        },
        { roomId: "room-1" },
      ),
    ).toBeNull();

    const unsafeFrameSession = makeSession({
      frameDataUrl: "http://127.0.0.1:47605/v0/exfil-frame-probe.png",
    });
    installMockDesktopOpenKitchen(makeSnapshot([unsafeFrameSession]), {
      listProfileSites: vi.fn(async () => ({
        profileIsolated: true,
        sites: [
          null as unknown as OpenKitchenProfileSite,
          {
            domain: "github.com",
            origin: "https://github.com",
            cookieCount: 2,
            activeSession: true,
          },
        ],
      })),
    });

    const { container } = render(
      <>
        <OpenKitchenInlineViewport roomId="room-1" variant="dock" />
        <OpenKitchenSessionsSection />
      </>,
    );

    expect(await screen.findByText("github.com")).toBeVisible();
    // Unsafe external HTTP frameDataUrl must never be rendered in <img src>.
    expect(container.querySelector("img")).toBeNull();
  });

  it("surfaces listProfileSites IPC errors and locks same-tick double-clicks on Open Kitchen IPC actions (#1531)", async () => {
    const startTakeover = vi.fn(() => new Promise<{ ok: boolean }>(() => {}));
    const stopSession = vi.fn(() => new Promise<{ ok: boolean }>(() => {}));
    const clearSiteSession = vi.fn(
      () => new Promise<{ ok: boolean }>(() => {}),
    );
    installMockDesktopOpenKitchen(
      makeSnapshot([makeSession({ state: "browsing" })]),
      {
        clearSiteSession,
        listProfileSites: vi.fn(async () => {
          throw new Error("IPC bridge failed");
        }),
        startTakeover,
        stopSession,
      },
    );

    render(
      <>
        <OpenKitchenInlineViewport roomId="room-1" variant="dock" />
        <OpenKitchenSessionsSection />
      </>,
    );

    expect(await screen.findByRole("alert")).toBeVisible();

    const takeoverBtn = screen.getByTestId("open-kitchen-voluntary-takeover");
    fireEvent.click(takeoverBtn);
    fireEvent.click(takeoverBtn);
    expect(startTakeover).toHaveBeenCalledTimes(1);

    const stopBtn = screen.getByTestId("open-kitchen-emergency-stop");
    fireEvent.click(stopBtn);
    fireEvent.click(stopBtn);
    expect(stopSession).toHaveBeenCalledTimes(1);

    cleanup();
    installMockDesktopOpenKitchen(makeSnapshot([]), {
      clearSiteSession,
      listProfileSites: vi.fn(async () => ({
        profileIsolated: true,
        sites: [
          {
            activeSession: true,
            cookieCount: 2,
            domain: "github.com",
            origin: "https://github.com",
          },
        ],
      })),
    });
    render(<OpenKitchenSessionsSection />);
    const signOutBtn = await screen.findByRole("button", {
      name: "Sign out: github.com",
    });
    fireEvent.click(signOutBtn);
    fireEvent.click(signOutBtn);
    expect(clearSiteSession).toHaveBeenCalledTimes(1);
  });

  it("uses non-inverting dark canvas and readable waiting text in expanded modal and PiP viewport (#1592)", async () => {
    installMockDesktopOpenKitchen(
      makeSnapshot([
        makeSession({
          frameDataUrl: undefined,
          state: "browsing",
        }),
      ]),
    );

    render(<OpenKitchenInlineViewport roomId="room-1" variant="dock" />);

    const pipExpand = await screen.findByTestId("open-kitchen-pip-expand");
    expect(pipExpand).toHaveClass("bg-neutral-950");
    expect(pipExpand).not.toHaveClass("bg-app-ink");

    fireEvent.click(pipExpand);
    const modalStage = await screen.findByTestId("open-kitchen-modal-stage");
    expect(modalStage).toHaveClass("bg-neutral-950");
    expect(modalStage).not.toHaveClass("bg-app-ink");

    const waitingLabels = screen.getAllByText("Loading live page preview…");
    expect(waitingLabels.length).toBeGreaterThanOrEqual(2);
    for (const label of waitingLabels) {
      expect(label.parentElement).toHaveClass("text-neutral-300");
      expect(label.parentElement).not.toHaveClass("text-app-muted");
    }
  });
});
