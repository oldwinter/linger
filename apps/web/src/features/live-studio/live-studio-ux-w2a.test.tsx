import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { liveStudioMessages } from "./live-studio.messages";
import { StudioApprovalDrawer } from "./studio-approval-drawer";
import {
  StudioHandoffOverlay,
  truncateMicroLabel,
  type HandoffActorAnchor,
} from "./studio-handoff-overlay";
import { StudioTimelapsePanel } from "./studio-timelapse-panel";
import * as timelapseExporter from "./timelapse-exporter";
import { readTimelapseThemePalette } from "./timelapse-palette";
import { createSampleTimelapseData } from "./timelapse-renderer";
import type { LiveStudioAgentEntry, LiveStudioHandoffEdge } from "./types";

const TENANT_ID = "tenant-ux-w2a";

function makeAgent(
  overrides: Partial<LiveStudioAgentEntry> & {
    readonly actor_id: string;
    readonly display_name: string;
  },
): LiveStudioAgentEntry {
  return {
    activity_label: "Needs review",
    avatar_key: "figure:band_04:698470",
    compacting: false,
    error_streak: 0,
    role: "Builder",
    room_id: "room-1",
    state: "needs_you",
    ...overrides,
  };
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Live Studio Wave 2A UX regressions", () => {
  it("isolates cross-agent in-flight resolve and error states in StudioApprovalDrawer and focuses the responsive sheet on open", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveAgentA!: (value: unknown) => void;
    const postDecision = vi.fn(
      ({ params }: { params: Record<string, string> }) => {
        if (params.decisionId === "dec-a") {
          return new Promise((resolve) => {
            resolveAgentA = resolve;
          });
        }
        return { ok: true };
      },
    );

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        decisions: [
          {
            card: {
              id: "dec-a",
              kind: "room_creation",
              requester: {
                display_name: "Agent Alpha",
                id: "agent-a",
                kind: "agent",
              },
              room_creation: { brief: "Create Alpha Room", name: "Alpha" },
              status: "pending",
              title: "Approve Alpha",
              version: 1,
            },
            decision_id: "dec-a",
            message_id: "msg-a",
            room_id: "room-a",
            room_name: "Alpha Ops",
          },
          {
            card: {
              id: "dec-b",
              kind: "room_creation",
              requester: {
                display_name: "Agent Beta",
                id: "agent-b",
                kind: "agent",
              },
              room_creation: { brief: "Create Beta Room", name: "Beta" },
              status: "pending",
              title: "Approve Beta",
              version: 1,
            },
            decision_id: "dec-b",
            message_id: "msg-b",
            room_id: "room-b",
            room_name: "Beta Ops",
          },
        ],
        waiting_work_items: [],
      }))
      .on("POST", "/v0/decisions/{decisionId}", postDecision);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onClose = vi.fn();
    const onDecisionResolved = vi.fn();

    const agentA = makeAgent({
      actor_id: "agent-a",
      decision_id: "dec-a",
      display_name: "Agent Alpha",
      room_id: "room-a",
    });
    const agentB = makeAgent({
      actor_id: "agent-b",
      decision_id: "dec-b",
      display_name: "Agent Beta",
      room_id: "room-b",
    });

    const wrap = (agent: LiveStudioAgentEntry) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <StudioApprovalDrawer
              agent={agent}
              onClose={onClose}
              onDecisionResolved={onDecisionResolved}
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const { rerender } = render(wrap(agentA));
    const drawer = await screen.findByTestId("live-studio-approval-drawer");
    // Initial focus moves into the drawer for immediate < xl visibility & keyboard access
    expect(document.activeElement).toBe(drawer);
    expect(screen.getByTestId("live-studio-approval-drawer-shell")).toHaveClass(
      "fixed",
    );
    expect(
      screen.getByTestId("live-studio-approval-drawer-backdrop"),
    ).toBeInTheDocument();

    const approveAlpha = await within(drawer).findByRole("button", {
      name: "Approve",
    });
    fireEvent.click(approveAlpha);
    await waitFor(() => expect(postDecision).toHaveBeenCalledTimes(1));

    // Switch drawer to Agent Beta while Agent Alpha's submit is still in-flight
    rerender(wrap(agentB));
    expect(await within(drawer).findByText("Approve Beta")).toBeVisible();
    expect(document.activeElement).toBe(drawer);

    // Agent Alpha resolves late -> MUST NOT close Agent Beta's drawer!
    await act(async () => {
      resolveAgentA({ ok: true });
    });
    await waitFor(() =>
      expect(onDecisionResolved).toHaveBeenCalledWith("Agent Alpha"),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(within(drawer).queryByRole("alert")).toBeNull();

    // Now test delayed error from Agent Beta does not bleed into Agent Alpha
    let finishBeta: ((value: unknown) => void) | undefined;
    const postBeta = vi.fn(() => {
      return new Promise((resolve) => {
        finishBeta = resolve;
      });
    });
    runtime.server.on("POST", "/v0/decisions/{decisionId}", postBeta);

    const approveBeta = await within(drawer).findByRole("button", {
      name: "Approve",
    });
    fireEvent.click(approveBeta);
    await waitFor(() => expect(postBeta).toHaveBeenCalledTimes(1));
    rerender(wrap(agentA));

    await act(async () => {
      finishBeta!(teamHubErrorResponse(500, "FAIL", "Beta failed"));
    });
    expect(within(drawer).queryByRole("alert")).toBeNull();
  });

  it("restores opener focus on close via microtask and traps Tab/Shift+Tab only in < xl overlay mode", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      decisions: [
        {
          card: {
            id: "dec-focus-1",
            kind: "room_creation",
            requester: {
              display_name: "Agent Focus",
              id: "agent-focus",
              kind: "agent",
            },
            room_creation: { brief: "Create Focus Room", name: "Focus" },
            status: "pending",
            title: "Approve Focus",
            version: 1,
          },
          decision_id: "dec-focus-1",
          message_id: "msg-focus-1",
          room_id: "room-focus",
          room_name: "Focus Ops",
        },
      ],
      waiting_work_items: [],
    }));

    let narrowOverlay = true;
    const originalMatchMedia = Object.getOwnPropertyDescriptor(
      window,
      "matchMedia",
    );
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches: query.includes("1279.98px") ? narrowOverlay : false,
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      }),
      writable: true,
    });

    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const focusAgent = makeAgent({
        actor_id: "agent-focus",
        decision_id: "dec-focus-1",
        display_name: "Agent Focus",
        room_id: "room-focus",
      });

      const renderHost = (open: boolean) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <button data-testid="drawer-opener-trigger" type="button">
                Open Focus Agent
              </button>
              {open ? (
                <StudioApprovalDrawer
                  agent={focusAgent}
                  onClose={vi.fn()}
                  onDecisionResolved={vi.fn()}
                  tenantId={TENANT_ID}
                />
              ) : null}
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );

      const { rerender } = render(renderHost(false));
      const opener = screen.getByTestId("drawer-opener-trigger");
      opener.focus();
      expect(document.activeElement).toBe(opener);

      // Mount drawer -> captures opener and focuses drawer
      rerender(renderHost(true));
      const drawer = await screen.findByTestId("live-studio-approval-drawer");
      expect(document.activeElement).toBe(drawer);
      const closeBtn = within(drawer).getByRole("button", {
        name: "Close panel",
      });
      const openRoomLink = await within(drawer).findByRole("link", {
        name: "Open in Room",
      });

      // At < xl (narrowOverlay=true): Tab on last focusable wraps to first, Shift+Tab on first wraps to last
      openRoomLink.focus();
      const tabForward = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Tab",
      });
      window.dispatchEvent(tabForward);
      expect(tabForward.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(closeBtn);

      const tabBackward = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Tab",
        shiftKey: true,
      });
      window.dispatchEvent(tabBackward);
      expect(tabBackward.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(openRoomLink);

      // At >= xl (narrowOverlay=false): Tab is NOT trapped
      narrowOverlay = false;
      openRoomLink.focus();
      const desktopTab = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Tab",
      });
      window.dispatchEvent(desktopTab);
      expect(desktopTab.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(openRoomLink);

      // Closing/unmounting restores focus to original trigger via microtask
      rerender(renderHost(false));
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(opener);
    } finally {
      if (originalMatchMedia) {
        Object.defineProperty(window, "matchMedia", originalMatchMedia);
      } else {
        Reflect.deleteProperty(window, "matchMedia");
      }
    }
  });

  it("keeps Living Flight Pill alive when Tabbing from a non-last midpoint button onto Open Room", () => {
    const anchors = new Map<string, HandoffActorAnchor>([
      [
        "a1",
        {
          accentColor: "#356B70",
          bounds: { height: 120, left: 20, top: 20, width: 220 },
          displayName: "Fox",
          point: { x: 130, y: 80 },
        },
      ],
      [
        "a2",
        {
          accentColor: "#3D618B",
          bounds: { height: 120, left: 300, top: 20, width: 220 },
          displayName: "Pelican",
          point: { x: 410, y: 80 },
        },
      ],
      [
        "a3",
        {
          accentColor: "#7A5230",
          bounds: { height: 120, left: 580, top: 20, width: 220 },
          displayName: "Badger",
          point: { x: 690, y: 80 },
        },
      ],
    ]);
    const edges: LiveStudioHandoffEdge[] = [
      {
        from_actor_id: "a1",
        kind: "recent_handoff",
        label: "Handed off build",
        occurred_at: new Date().toISOString(),
        room_id: "room-1",
        to_actor_id: "a2",
      },
      {
        from_actor_id: "a2",
        kind: "recent_handoff",
        label: "Handed off QA",
        occurred_at: new Date().toISOString(),
        room_id: "room-2",
        to_actor_id: "a3",
      },
    ];
    const onActiveLaneChange = vi.fn();

    render(
      <MemoryRouter>
        <StudioHandoffOverlay
          activeLaneIndex={null}
          anchorsByActor={anchors}
          connectedEdgeIndices={new Set()}
          edges={edges}
          laneMode="smart"
          onActiveLaneChange={onActiveLaneChange}
          redact={false}
          reducedMotion={false}
          spotlightActive={false}
          stageHeight={400}
          stageWidth={900}
          tenantId={TENANT_ID}
          visible={true}
        />
      </MemoryRouter>,
    );

    const firstLaneBtn = screen.getByTestId("handoff-lane-btn-0");
    const secondLaneBtn = screen.getByTestId("handoff-lane-btn-1");

    // Focus the FIRST (non-last) lane midpoint -> Living Flight Pill mounts inside the same lane container
    fireEvent.focus(firstLaneBtn);
    const pill = screen.getByTestId("handoff-flight-pill");
    const openRoomLink = within(pill).getByTestId(
      "handoff-flight-pill-room-link",
    );

    // Verify DOM focus order: Open Room link appears BEFORE the second lane midpoint button
    expect(
      Boolean(
        openRoomLink.compareDocumentPosition(secondLaneBtn) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    // Simulating Tab from midpoint button -> Open Room link keeps the pill alive!
    fireEvent.blur(firstLaneBtn, { relatedTarget: openRoomLink });
    expect(screen.getByTestId("handoff-flight-pill")).toBeVisible();
    expect(screen.getByTestId("handoff-flight-pill-room-link")).toHaveAttribute(
      "href",
      `/t/${TENANT_ID}/rooms/room-1/chat`,
    );

    // Moving focus outside the container (e.g. to second lane button) dismisses lane 0's pill
    fireEvent.blur(openRoomLink, { relatedTarget: secondLaneBtn });
    expect(screen.queryByTestId("handoff-flight-pill")).toBeNull();
  });

  it("enforces synchronous export ref lock, preserves AbortError on WebM abort, slices non-BMP Emoji safely, and strips noisy Whip emojis", async () => {
    // 1. Non-BMP Emoji safe O(n) slicing produces zero lone UTF-16 surrogates
    const samples = [
      "\u{1F680}\u{1F4CC}\u2705\u{1F6E1}\uFE0FBot",
      "A\u{1F680}\u{1F4CC}\u2705\u{1F6E1}\uFE0F",
      "\u{1F680}\u{1F4CC}\u{1F525}\u{1F389}\u{1F9EA}\u{1F6E0}",
    ];
    for (const sample of samples) {
      const sliced = truncateMicroLabel(sample, 5);
      expect(hasLoneSurrogate(sliced)).toBe(false);
      expect(sliced.endsWith("…")).toBe(true);
    }
    expect(truncateMicroLabel("\u{1F680}\u{1F4CC}\u2705", 5)).toBe(
      "\u{1F680}\u{1F4CC}\u2705",
    );

    // 2. Whip bubble copy contains zero decorative emojis
    const whipValues = [
      liveStudioMessages.whipBubbleBoosted.source,
      liveStudioMessages.whipBubbleWake.source,
      liveStudioMessages.whipBubbleRecover.source,
      liveStudioMessages.whipBubbleCombo2.source,
      liveStudioMessages.whipBubbleOverdrive.source,
      liveStudioMessages.whipBubbleNeedsYou.source,
      liveStudioMessages.whipBubbleQuota.source,
      liveStudioMessages.whipBubbleNoRoom.source,
      liveStudioMessages.whipBubbleSendFailed.source,
    ];
    for (const text of whipValues) {
      expect(typeof text).toBe("string");
      expect(String(text)).not.toMatch(
        /[\u{26A1}\u{1F527}\u{1F4A8}\u{1F525}\u{1F605}\u{23F3}]/u,
      );
    }

    // 3. WebM export preserves AbortError even when recorder.stop() throws during cleanup
    const trackStop = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      arc: vi.fn(),
      beginPath: vi.fn(),
      clearRect: vi.fn(),
      clip: vi.fn(),
      closePath: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      drawImage: vi.fn(),
      ellipse: vi.fn(),
      fill: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: "",
      fillText: vi.fn(),
      font: "",
      globalAlpha: 1,
      lineCap: "butt",
      lineTo: vi.fn(),
      lineWidth: 1,
      measureText: vi.fn(() => ({ width: 20 })),
      moveTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      restore: vi.fn(),
      rotate: vi.fn(),
      save: vi.fn(),
      scale: vi.fn(),
      setLineDash: vi.fn(),
      stroke: vi.fn(),
      strokeStyle: "",
      textAlign: "left",
      textBaseline: "top",
      translate: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const originalCaptureStream = Object.getOwnPropertyDescriptor(
      HTMLCanvasElement.prototype,
      "captureStream",
    );
    Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
      configurable: true,
      value: vi.fn(() => ({ getTracks: () => [{ stop: trackStop }] })),
      writable: true,
    });
    class ThrowingOnStopRecorder {
      static isTypeSupported = vi.fn(() => true);
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onerror: (() => void) | null = null;
      onstop: (() => void) | null = null;
      state: "inactive" | "recording" = "inactive";
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        throw new Error("InvalidStateError on cleanup");
      }
    }
    vi.stubGlobal("MediaRecorder", ThrowingOnStopRecorder);
    try {
      const controller = new AbortController();
      let calls = 0;
      const runExport = () =>
        timelapseExporter.exportTimelapseWebm({
          aspectRatio: "16:9",
          avatarImages: new Map(),
          data: createSampleTimelapseData(),
          labels: {
            activeWindow: "2h 10m active",
            brandMark: "LingerX",
            dawnTitle: "Morning handoff ready",
            idleReplayNote: "Standing by",
            metrics: [],
            redactedBadge: "Redacted",
            titleNight: "While you slept",
          },
          palette: readTimelapseThemePalette(null),
          redact: true,
          signal: controller.signal,
          wait: async () => {
            calls += 1;
            if (calls === 2) controller.abort();
          },
        });
      class UnsupportedRecorder extends ThrowingOnStopRecorder {
        constructor() {
          super();
          throw new Error("Recorder unavailable");
        }
      }
      vi.stubGlobal("MediaRecorder", UnsupportedRecorder);
      await expect(runExport()).rejects.toThrow("Recorder unavailable");
      expect(trackStop).toHaveBeenCalledTimes(1);
      trackStop.mockClear();

      vi.stubGlobal("MediaRecorder", ThrowingOnStopRecorder);
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      vi.spyOn(
        ThrowingOnStopRecorder.prototype,
        "start",
      ).mockImplementationOnce(() => {
        throw new Error("Recorder could not start");
      });
      await expect(runExport()).rejects.toThrow("Recorder could not start");
      expect(trackStop).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
      trackStop.mockClear();
      await expect(runExport()).rejects.toMatchObject({ name: "AbortError" });
      expect(trackStop).toHaveBeenCalledTimes(1);
    } finally {
      if (originalCaptureStream) {
        Object.defineProperty(
          HTMLCanvasElement.prototype,
          "captureStream",
          originalCaptureStream,
        );
      } else {
        Reflect.deleteProperty(HTMLCanvasElement.prototype, "captureStream");
      }
    }

    // 4. Synchronous ref concurrency lock in StudioTimelapsePanel prevents same-tick duplicate exports
    let finishGif!: (blob: Blob) => void;
    const exportGifSpy = vi
      .spyOn(timelapseExporter, "exportTimelapseGif")
      .mockImplementation(
        () =>
          new Promise<Blob>((resolve) => {
            finishGif = resolve;
          }),
      );
    vi.spyOn(timelapseExporter, "triggerBlobDownload").mockImplementation(
      () => {},
    );

    render(
      <MemoryRouter>
        <StudioTimelapsePanel
          data={createSampleTimelapseData()}
          isLoading={false}
          onRedactChange={vi.fn()}
          redact={true}
          reducedMotion={true}
          tenantId={TENANT_ID}
          unavailable={false}
          visible={true}
        />
      </MemoryRouter>,
    );

    const exportGifBtn = screen.getByRole("button", {
      name: /Export 10s GIF/i,
    });
    fireEvent.click(exportGifBtn);
    fireEvent.click(exportGifBtn);
    await waitFor(() => expect(exportGifSpy).toHaveBeenCalledTimes(1));

    await act(async () => {
      finishGif(new Blob(["GIF89a"], { type: "image/gif" }));
    });
    await waitFor(() =>
      expect(
        screen.getByText(/Saved lingerx-overnight-timelapse\.gif/i),
      ).toBeVisible(),
    );
  });
});
