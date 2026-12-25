import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { OpenKitchenExpandedModal } from "./open-kitchen-expanded-modal";
import { OpenKitchenSessionsSection } from "./open-kitchen-sessions-section";
import {
  computeContainedMediaBox,
  cursorPercentPosition,
  mapClientPointToContainedViewport,
  resolveMediaIntrinsicSize,
} from "./open-kitchen-shared";
import { resetOpenKitchenStoreForTests } from "./open-kitchen-store";
import type {
  OpenKitchenBridgeApi,
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
  OpenKitchenWindow,
} from "./open-kitchen-types";
import { OpenKitchenViewportCard } from "./open-kitchen-viewport";
import { RoomOpenKitchenDockSlot } from "./room-open-kitchen-dock-slot";

function makeSession(
  overrides: Partial<OpenKitchenSessionView> = {},
): OpenKitchenSessionView {
  return {
    agentId: "agent-a",
    canTakeOver: false,
    cursor: {
      action: "click",
      label: "Sign in",
      seq: 1,
      viewportHeight: 800,
      viewportWidth: 1280,
      x: 640,
      y: 400,
    },
    displayUrl: "https://shop.example.com/login",
    domain: "shop.example.com",
    frameDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    frameHeight: 800,
    frameSeq: 1,
    frameWidth: 1280,
    interactive: true,
    isolated: true,
    pageTitle: "Shop Login",
    roomId: "room-a",
    runRef: "run-a",
    sessionId: "sess-a",
    state: "user_taking_over",
    stepKind: "takeover",
    stepSummary: "Waiting for user login",
    updatedAt: "2026-12-25T10:00:00.000Z",
    ...overrides,
  };
}

function makeSnapshot(
  sessions: readonly OpenKitchenSessionView[],
): OpenKitchenSnapshot {
  return {
    activeSessionId: sessions[0]?.sessionId,
    airgapEnabled: false,
    available: true,
    packInstalled: true,
    sessions,
    updatedAt: "2026-12-25T10:00:00.000Z",
  };
}

function installDesktopBridge(
  initial: OpenKitchenSnapshot,
  overrides?: Partial<OpenKitchenBridgeApi>,
) {
  let subscriber: ((snap: OpenKitchenSnapshot) => void) | null = null;
  let current = initial;
  const bridge: OpenKitchenBridgeApi = {
    clearAllSessions: vi.fn(async () => ({
      ok: true,
      profileSites: { profileIsolated: true, sites: [] },
    })),
    clearSiteSession: vi.fn(async () => ({
      ok: true,
      profileSites: { profileIsolated: true, sites: [] },
    })),
    getState: vi.fn(async () => current),
    listProfileSites: vi.fn(async () => ({
      profileIsolated: true,
      sites: [
        {
          activeSession: true,
          cookieCount: 3,
          domain: "shop.example.com",
          origin: "https://shop.example.com",
        },
      ],
    })),
    resumeTakeover: vi.fn(async () => ({ ok: true, snapshot: current })),
    sendTakeoverInput: vi.fn(async () => ({ ok: true, snapshot: current })),
    setWatching: vi.fn(async () => ({ ok: true, snapshot: current })),
    startTakeover: vi.fn(async () => ({ ok: true, snapshot: current })),
    stopSession: vi.fn(async () => ({ ok: true, snapshot: current })),
    subscribe: vi.fn((cb) => {
      subscriber = cb;
      cb(current);
      return () => {
        if (subscriber === cb) subscriber = null;
      };
    }),
    ...overrides,
  };
  (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };
  return {
    bridge,
    push: (next: OpenKitchenSnapshot) => {
      current = next;
      subscriber?.(next);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetOpenKitchenStoreForTests();
  delete (window as OpenKitchenWindow).lingerDesktop;
});

describe("Open Kitchen Wave 2A UX regressions", () => {
  it("maps object-contain letterbox clicks accurately and ignores clicks in horizontal/vertical letterbox bars", async () => {
    // Wide container (1000x400) with 4:3 media (800x600 -> rendered 533.33x400 centered at x=[233.33, 766.67])
    const wideBox = computeContainedMediaBox(1000, 400, 800, 600);
    expect(wideBox).not.toBeNull();
    expect(wideBox!.width).toBeCloseTo(533.333, 2);
    expect(wideBox!.height).toBeCloseTo(400, 2);
    expect(wideBox!.offsetX).toBeCloseTo(233.333, 2);
    expect(wideBox!.offsetY).toBe(0);

    // Click inside left letterbox bar -> null (ignored, never dispatched out-of-bounds)
    expect(
      mapClientPointToContainedViewport({
        clientX: 100,
        clientY: 200,
        containerRect: { height: 400, left: 0, top: 0, width: 1000 },
        mediaHeight: 600,
        mediaWidth: 800,
        viewportHeight: 600,
        viewportWidth: 800,
      }),
    ).toBeNull();

    // Click inside right letterbox bar -> null
    expect(
      mapClientPointToContainedViewport({
        clientX: 900,
        clientY: 200,
        containerRect: { height: 400, left: 0, top: 0, width: 1000 },
        mediaHeight: 600,
        mediaWidth: 800,
        viewportHeight: 600,
        viewportWidth: 800,
      }),
    ).toBeNull();

    // Click at exact top-left of rendered content box -> (0, 0)
    expect(
      mapClientPointToContainedViewport({
        clientX: wideBox!.offsetX,
        clientY: 0,
        containerRect: { height: 400, left: 0, top: 0, width: 1000 },
        mediaHeight: 600,
        mediaWidth: 800,
        viewportHeight: 600,
        viewportWidth: 800,
      }),
    ).toEqual({ x: 0, y: 0 });

    // Click at center of rendered content box -> (400, 300)
    expect(
      mapClientPointToContainedViewport({
        clientX: 500,
        clientY: 200,
        containerRect: { height: 400, left: 0, top: 0, width: 1000 },
        mediaHeight: 600,
        mediaWidth: 800,
        viewportHeight: 600,
        viewportWidth: 800,
      }),
    ).toEqual({ x: 400, y: 300 });

    // Tall container (400x800) with 2:1 wide media (1600x800 -> rendered 400x200 centered at y=[300, 500])
    expect(
      mapClientPointToContainedViewport({
        clientX: 200,
        clientY: 150,
        containerRect: { height: 800, left: 0, top: 0, width: 400 },
        mediaHeight: 800,
        mediaWidth: 1600,
        viewportHeight: 800,
        viewportWidth: 1600,
      }),
    ).toBeNull();

    expect(
      mapClientPointToContainedViewport({
        clientX: 300,
        clientY: 400,
        containerRect: { height: 800, left: 0, top: 0, width: 400 },
        mediaHeight: 800,
        mediaWidth: 1600,
        viewportHeight: 800,
        viewportWidth: 1600,
      }),
    ).toEqual({ x: 1200, y: 400 });

    // Cursor overlay aligns inside the letterboxed content box rather than the full container
    const cursorPos = cursorPercentPosition(
      {
        action: "click",
        seq: 1,
        viewportHeight: 600,
        viewportWidth: 800,
        x: 0,
        y: 300,
      },
      {
        containerHeight: 400,
        containerWidth: 1000,
        mediaHeight: 600,
        mediaWidth: 800,
      },
    );
    expect(cursorPos.leftPct).toBeCloseTo(23.333, 2);
    expect(cursorPos.topPct).toBeCloseTo(50, 2);

    // Non-finite inputs (NaN / Infinity / -Infinity) fail closed cleanly
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(
        mapClientPointToContainedViewport({
          clientX: bad,
          clientY: 200,
          containerRect: { height: 400, left: 0, top: 0, width: 1000 },
          mediaHeight: 600,
          mediaWidth: 800,
          viewportHeight: 600,
          viewportWidth: 800,
        }),
      ).toBeNull();
      expect(
        mapClientPointToContainedViewport({
          clientX: 500,
          clientY: 200,
          containerRect: { height: 400, left: bad, top: 0, width: 1000 },
          mediaHeight: 600,
          mediaWidth: 800,
          viewportHeight: 600,
          viewportWidth: 800,
        }),
      ).toBeNull();
      expect(
        mapClientPointToContainedViewport({
          clientX: 500,
          clientY: 200,
          containerRect: { height: 400, left: 0, top: 0, width: 1000 },
          mediaHeight: 600,
          mediaWidth: 800,
          viewportHeight: 600,
          viewportWidth: bad,
        }),
      ).toBeNull();

      const safeNoLayout = cursorPercentPosition({
        action: "click",
        seq: 1,
        viewportHeight: bad,
        viewportWidth: bad,
        x: bad,
        y: bad,
      });
      expect(Number.isFinite(safeNoLayout.leftPct)).toBe(true);
      expect(Number.isFinite(safeNoLayout.topPct)).toBe(true);
      expect(safeNoLayout.leftPct).toBeGreaterThanOrEqual(2);
      expect(safeNoLayout.leftPct).toBeLessThanOrEqual(98);
      expect(safeNoLayout.topPct).toBeGreaterThanOrEqual(2);
      expect(safeNoLayout.topPct).toBeLessThanOrEqual(98);

      const safeWithBadLayout = cursorPercentPosition(
        {
          action: "click",
          seq: 2,
          viewportHeight: 600,
          viewportWidth: 800,
          x: bad,
          y: 300,
        },
        {
          containerHeight: bad,
          containerWidth: 1000,
          mediaHeight: 600,
          mediaWidth: bad,
        },
      );
      expect(Number.isFinite(safeWithBadLayout.leftPct)).toBe(true);
      expect(Number.isFinite(safeWithBadLayout.topPct)).toBe(true);
      expect(safeWithBadLayout.leftPct).toBeGreaterThanOrEqual(2);
      expect(safeWithBadLayout.leftPct).toBeLessThanOrEqual(98);
      expect(safeWithBadLayout.topPct).toBeGreaterThanOrEqual(2);
      expect(safeWithBadLayout.topPct).toBeLessThanOrEqual(98);
    }

    // Intrinsic size resolution supports both <img> and <video>
    const videoEl = document.createElement("video");
    Object.defineProperty(videoEl, "videoWidth", { value: 1920 });
    Object.defineProperty(videoEl, "videoHeight", { value: 1080 });
    expect(resolveMediaIntrinsicSize(videoEl, 1280, 800)).toEqual({
      height: 1080,
      width: 1920,
    });

    // End-to-end modal click ignores letterbox bars and maps interior point accurately
    const session = makeSession({
      frameHeight: 600,
      frameWidth: 800,
    });
    const { bridge } = installDesktopBridge(makeSnapshot([session]));

    render(
      <OpenKitchenExpandedModal
        airgapEnabled={false}
        onClose={vi.fn()}
        session={session}
      />,
    );

    const stage = screen.getByTestId("open-kitchen-interactive-stage");
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      bottom: 400,
      height: 400,
      left: 0,
      right: 1000,
      toJSON: () => ({}),
      top: 0,
      width: 1000,
      x: 0,
      y: 0,
    });

    // Click in left letterbox bar -> ignored
    fireEvent.click(stage, { clientX: 50, clientY: 200 });
    expect(bridge.sendTakeoverInput).not.toHaveBeenCalled();

    // Click at 1/4 inside rendered content box: offsetX (233.33) + 0.25 * 533.33 = 366.67 -> x=200
    fireEvent.click(stage, { clientX: 366.67, clientY: 100 });
    await waitFor(() => {
      expect(bridge.sendTakeoverInput).toHaveBeenCalledWith(
        "sess-a",
        expect.objectContaining({ type: "click", x: 200, y: 150 }),
      );
    });
  });

  it("binds borrowed cross-room urgent session Emergency Stop and Handoff Note strictly to owner Room A, never Room B", async () => {
    const runtime = createTestTeamHubRuntime();
    const canceledPaths: { roomId: string; runId: string }[] = [];
    const sentMessages: { body: unknown; roomId: string }[] = [];

    runtime.server
      .on("POST", "/v0/rooms/{roomId}/runs/{runId}/cancel", ({ params }) => {
        canceledPaths.push({
          roomId: String(params.roomId),
          runId: String(params.runId),
        });
        return { ok: true };
      })
      .on("POST", "/v0/rooms/{roomId}/messages", ({ body, params }) => {
        sentMessages.push({ body, roomId: String(params.roomId) });
        return {
          created_at: "2026-12-25T10:00:05.000Z",
          id: "msg-handoff-a",
          raw_message: "Signed in on Room A",
          room_id: String(params.roomId),
          segments: [],
        };
      });

    const roomASession = makeSession({
      agentId: "agent-a",
      roomId: "room-a",
      runRef: "run-a",
      sessionId: "sess-a",
      state: "user_taking_over",
    });
    const { bridge } = installDesktopBridge(makeSnapshot([roomASession]));

    const cancelRoomB = vi.fn(async () => {});
    const sendHandoffToRoomB = vi.fn(async () => {});

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <RoomOpenKitchenDockSlot
          dock={{
            cancelRoomRun: cancelRoomB,
            entries: [
              {
                agent: { display_name: "Bob", id: "agent-b" },
                runId: "run-b",
                runtimeStatus: {
                  runStatus: {
                    agent: {
                      display_name: "Bob",
                      id: "agent-b",
                      kind: "agent",
                    },
                    id: "rs-b",
                    room_id: "room-b",
                    run_id: "run-b",
                    state: "Running",
                    updated_at: "2026-12-25T10:00:00.000Z",
                  } as never,
                  state: "Running",
                },
              },
            ],
            onSendHandoffNote: sendHandoffToRoomB,
            roomId: "room-b",
            standalone: false,
          }}
        />
      </TeamHubRuntimeProvider>,
    );

    expect(await screen.findByTestId("open-kitchen-viewport")).toBeVisible();

    // Submit handoff note -> must steer into Room A, NEVER Room B
    const noteInput = screen.getByTestId("open-kitchen-handoff-note-input");
    fireEvent.change(noteInput, { target: { value: "Signed in on Room A" } });
    fireEvent.click(screen.getByTestId("open-kitchen-takeover-resume"));

    await waitFor(() => {
      expect(bridge.resumeTakeover).toHaveBeenCalledWith("sess-a");
      expect(sentMessages).toHaveLength(1);
    });
    expect(sentMessages[0]?.roomId).toBe("room-a");
    expect(sendHandoffToRoomB).not.toHaveBeenCalled();

    // Emergency Stop -> must cancel Room A's run-a, NEVER Room B's run-b
    fireEvent.click(screen.getByTestId("open-kitchen-emergency-stop"));
    await waitFor(() => {
      expect(bridge.stopSession).toHaveBeenCalledWith("sess-a");
      expect(canceledPaths).toEqual([{ roomId: "room-a", runId: "run-a" }]);
    });
    expect(cancelRoomB).not.toHaveBeenCalled();
  });

  it("keeps TakeoverElapsedPill advancing across per-frame updatedAt updates, resets transient state on session switch, guards CJK IME, and sets exact data-voice-risk markers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"));

    const initialSession = makeSession({
      sessionId: "sess-1",
      state: "user_taking_over",
      updatedAt: "2026-12-25T10:00:00.000Z",
    });
    const { bridge } = installDesktopBridge(makeSnapshot([initialSession]));

    const { rerender } = render(
      <OpenKitchenExpandedModal
        airgapEnabled={false}
        onClose={vi.fn()}
        session={initialSession}
      />,
    );

    const pill = screen.getByTestId("open-kitchen-elapsed-pill");
    expect(pill).toHaveClass("tabular-nums");
    expect(pill).toHaveTextContent("0s");

    // Advance 7 seconds while new frames bump session.updatedAt to "now"
    act(() => {
      vi.advanceTimersByTime(7_000);
    });
    rerender(
      <OpenKitchenExpandedModal
        airgapEnabled={false}
        onClose={vi.fn()}
        session={makeSession({
          frameSeq: 12,
          sessionId: "sess-1",
          state: "user_taking_over",
          updatedAt: "2026-12-25T10:00:07.000Z",
        })}
      />,
    );
    expect(screen.getByTestId("open-kitchen-elapsed-pill")).toHaveTextContent(
      "7s",
    );

    // Quick-type input guards CJK IME composition (isComposing / keyCode 229 / compositionStart)
    const input = screen.getByTestId("open-kitchen-quick-type-input");
    fireEvent.change(input, { target: { value: "nihao" } });
    fireEvent.compositionStart(input);
    const keyEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    Object.defineProperty(keyEvent, "isComposing", { value: true });
    input.dispatchEvent(keyEvent);
    fireEvent.submit(input.closest("form")!);
    expect(bridge.sendTakeoverInput).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);

    // Check data-voice-risk semantics in Expanded Modal
    expect(
      screen.getByTestId("open-kitchen-modal-emergency-stop"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(screen.getByRole("button", { name: "Enter" })).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(screen.getByRole("button", { name: "Tab" })).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(screen.getByRole("button", { name: "Backspace" })).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    const loginsToggle = screen.getByRole("button", {
      name: /Manage saved site logins/i,
    });
    expect(loginsToggle).not.toHaveAttribute("data-voice-close");
    expect(loginsToggle).not.toHaveAttribute("data-voice-risk");

    // Switching sessions cleanly resets quick-type draft and transient state
    rerender(
      <OpenKitchenExpandedModal
        airgapEnabled={false}
        onClose={vi.fn()}
        session={makeSession({
          sessionId: "sess-2",
          state: "user_taking_over",
          updatedAt: "2026-12-25T10:00:07.000Z",
        })}
      />,
    );
    expect(screen.getByTestId("open-kitchen-quick-type-input")).toHaveValue("");
    expect(screen.getByTestId("open-kitchen-elapsed-pill")).toHaveTextContent(
      "0s",
    );

    vi.useRealTimers();

    // Check read-only expand buttons omit data-voice-risk while Emergency Stop & Clear All carry data-voice-risk="never"
    const viewportSession = makeSession({
      canTakeOver: true,
      sessionId: "sess-3",
      state: "browsing",
    });
    render(
      <>
        <OpenKitchenViewportCard
          airgapEnabled={false}
          session={viewportSession}
          variant="dock"
        />
        <OpenKitchenSessionsSection />
      </>,
    );
    expect(screen.getByTestId("open-kitchen-emergency-stop")).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(screen.getByTestId("open-kitchen-pip-expand")).not.toHaveAttribute(
      "data-voice-risk",
    );
    const expandButtons = screen.getAllByRole("button", {
      name: "Expand view",
    });
    expect(expandButtons.length).toBeGreaterThanOrEqual(2);
    for (const btn of expandButtons) {
      expect(btn).not.toHaveAttribute("data-voice-risk");
    }
    const clearAllBtn = await screen.findByRole("button", {
      name: /Clear all browsing sessions/i,
    });
    expect(clearAllBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(clearAllBtn);
    expect(
      screen.getByRole("button", { name: /Clear all sessions/i }),
    ).toHaveAttribute("data-voice-risk", "never");
    const keepSessionsBtn = screen.getByRole("button", {
      name: /Keep sessions/i,
    });
    expect(keepSessionsBtn).toHaveAttribute("data-voice-close", "");
    expect(keepSessionsBtn).not.toHaveAttribute("data-voice-risk");
  });
});
