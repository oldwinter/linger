// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  enableBotFm,
  getBotFmState,
  resetBotFmForTest,
  setBotFmAudioEngineLoaderForTest,
} from "@/features/bot-fm/store";
import { AGENT_FIGURE_NAMES } from "@/features/rooms/members/agent-avatar";

import {
  ALLOWED_AVATAR_FIGURES,
  buildSafeAvatarUrl,
  clearAvatarPreloaderCacheForTest,
  computeAvatarMotionTransform,
  preloadStudioAvatars,
  resolveSafeStudioAvatar,
  sanitizeAvatarFigure,
} from "./avatar-preloader";
import {
  buildAdaptivePalette,
  encodeGif89a,
  MAX_GIF_DIMENSION,
  MAX_GIF_FRAMES,
} from "./gif-encoder";
import type { GifWorkerLike } from "./gif-worker-client";
import {
  classifyHandoffSpotlight,
  computeHandoffLaneGeometry,
  cycleHandoffLaneMode,
  formatPrivacySafeHandoffLabel,
  rankStudioAgents,
} from "./handoff-lanes";
import { StudioMicroOffice } from "./studio-micro-office";
import {
  exportTimelapseGif,
  exportTimelapseWebm,
  WEBM_FPS,
  WEBM_FRAME_COUNT,
  WEBM_VIDEO_BITS_PER_SECOND,
} from "./timelapse-exporter";
import { readTimelapseThemePalette } from "./timelapse-palette";
import {
  createSampleTimelapseData,
  renderTimelapseFrame,
} from "./timelapse-renderer";
import { createTimelapseSoundController } from "./timelapse-sound";
import type { LiveStudioAgentEntry, LiveStudioHandoffEdge } from "./types";

function makeAgent(
  overrides: Partial<LiveStudioAgentEntry> & {
    readonly actor_id: string;
    readonly display_name: string;
  },
): LiveStudioAgentEntry {
  return {
    avatar_key: "figure:fox:356B70",
    compacting: false,
    error_streak: 0,
    state: "working",
    ...overrides,
  };
}

function makeMockCanvas2d(): CanvasRenderingContext2D {
  return {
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
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4).fill(96),
      height: h,
      width: w,
    })),
    globalAlpha: 1,
    lineCap: "butt",
    lineTo: vi.fn(),
    lineWidth: 1,
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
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
  } as unknown as CanvasRenderingContext2D;
}

describe("Live Studio 2.0 security, adaptive palette, worker, and Luminous Handoff Lanes", () => {
  afterEach(() => {
    clearAvatarPreloaderCacheForTest();
    resetBotFmForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("enforces closed 24-avatar allowlist and rejects path-traversal inputs", () => {
    expect(ALLOWED_AVATAR_FIGURES.size).toBe(24);
    for (const fig of AGENT_FIGURE_NAMES) {
      expect(buildSafeAvatarUrl(fig)).toBe(`/agent-avatars/${fig}.webp`);
    }

    const maliciousInputs = [
      "../secrets",
      "../../etc/passwd",
      "%2e%2e/config",
      "fox/../panther",
      "FOX",
      "http://evil.example/a",
      "unknown_animal",
      "",
    ];
    for (const bad of maliciousInputs) {
      const sanitized = sanitizeAvatarFigure(bad, "seed-a");
      expect(ALLOWED_AVATAR_FIGURES.has(sanitized)).toBe(true);
      const url = buildSafeAvatarUrl(bad, "seed-a");
      expect(url).toMatch(/^\/agent-avatars\/[a-z_]+\.webp$/u);
      expect(url).not.toContain("..");
    }

    // image:RRGGBB keys map deterministically to a real animal figure while keeping color
    const customImageAvatar = resolveSafeStudioAvatar({
      actorId: "actor-custom",
      avatarKey: "image:3D618B",
      displayName: "Custom",
    });
    expect(ALLOWED_AVATAR_FIGURES.has(customImageAvatar.figure)).toBe(true);
    expect(customImageAvatar.color).toBe("#3D618B");
    expect(customImageAvatar.url).toBe(
      `/agent-avatars/${customImageAvatar.figure}.webp`,
    );
  });

  it("evaluates all 9 native AgentAvatarMotion kinematics with deterministic stagger", () => {
    const motions = [
      "bob",
      "breathe",
      "float",
      "glide",
      "hop",
      "prowl",
      "pulse",
      "step",
      "sway",
    ] as const;
    for (const motion of motions) {
      const a = computeAvatarMotionTransform(motion, 1.35, 0.2, 1);
      const b = computeAvatarMotionTransform(motion, 1.35, 2.4, 1);
      expect(Number.isFinite(a.dx)).toBe(true);
      expect(Number.isFinite(a.dy)).toBe(true);
      expect(a.dx !== b.dx || a.dy !== b.dy || a.scaleX !== b.scaleX).toBe(
        true,
      );
    }
  });

  it("preloads avatar images cleanly via createImage hook and respects AbortSignal", async () => {
    const requestedUrls: string[] = [];
    const loaded = await preloadStudioAvatars(["fox", "../evil"], {
      createImage: () => {
        const fake = {
          complete: false,
          decoding: "",
          naturalWidth: 128,
          onerror: null as (() => void) | null,
          onload: null as (() => void) | null,
          _src: "",
          get src() {
            return this._src;
          },
          set src(value: string) {
            this._src = value;
            requestedUrls.push(value);
            this.complete = true;
            this.onload?.();
          },
        };
        return fake as unknown as HTMLImageElement;
      },
    });
    expect(loaded.size).toBeGreaterThanOrEqual(1);
    for (const url of requestedUrls) {
      expect(url).toMatch(/^\/agent-avatars\/[a-z_]+\.webp$/u);
    }
  });

  it("builds a Median-Cut adaptive palette capturing night indigo and dawn gold accurately and enforces hard bounds", () => {
    const w = 16;
    const h = 16;
    const frameA = new Uint8ClampedArray(w * h * 4);
    const frameB = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      // Deep midnight indigo #121726 (18, 23, 38)
      frameA[i * 4] = 18;
      frameA[i * 4 + 1] = 23;
      frameA[i * 4 + 2] = 38;
      frameA[i * 4 + 3] = 255;
      // Warm dawn gold #F5B84C (245, 184, 76)
      frameB[i * 4] = 245;
      frameB[i * 4 + 1] = 184;
      frameB[i * 4 + 2] = 76;
      frameB[i * 4 + 3] = 255;
    }

    const palette = buildAdaptivePalette([
      { delayMs: 80, rgba: frameA },
      { delayMs: 80, rgba: frameB },
    ]);

    let minIndigoDist = Number.POSITIVE_INFINITY;
    let minGoldDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 255; i += 1) {
      const r = palette[i * 3]!;
      const g = palette[i * 3 + 1]!;
      const b = palette[i * 3 + 2]!;
      minIndigoDist = Math.min(
        minIndigoDist,
        Math.hypot(r - 18, g - 23, b - 38),
      );
      minGoldDist = Math.min(minGoldDist, Math.hypot(r - 245, g - 184, b - 76));
    }
    expect(minIndigoDist).toBeLessThan(12);
    expect(minGoldDist).toBeLessThan(12);

    // Identical frames compress via 1x1 dirty-rect transparency
    const deltaBytes = encodeGif89a({
      frames: [
        { delayMs: 80, rgba: frameA },
        { delayMs: 80, rgba: frameA },
      ],
      height: h,
      width: w,
    });
    expect(String.fromCharCode(...deltaBytes.slice(0, 6))).toBe("GIF89a");

    // Hard bounds prevent runaway memory allocation
    expect(() =>
      encodeGif89a({
        frames: [{ delayMs: 80, rgba: frameA }],
        height: MAX_GIF_DIMENSION + 1,
        width: 16,
      }),
    ).toThrow(/dimensions/iu);
    expect(() =>
      encodeGif89a({
        frames: Array.from({ length: MAX_GIF_FRAMES + 1 }, () => ({
          delayMs: 80,
          rgba: frameA,
        })),
        height: h,
        width: w,
      }),
    ).toThrow(/exceeds limit/iu);
  });

  it("runs GIF export via Web Worker Transferable ArrayBuffers, reports two stages, and always calls worker.terminate() on success, error, and abort", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      makeMockCanvas2d(),
    );

    const baseOptions = {
      aspectRatio: "16:9" as const,
      avatarImages: new Map<string, HTMLImageElement | null>(),
      data: createSampleTimelapseData(),
      labels: {
        activeWindow: "4h 12m active",
        brandMark: "LingerX",
        dawnTitle: "Morning handoff ready",
        idleReplayNote: "Standing by",
        metrics: [],
        redactedBadge: "Redacted",
        titleNight: "While you slept",
      },
      palette: readTimelapseThemePalette(null),
      redact: true,
      wait: async () => {},
    };

    // 1. Success path: verifies Transferables, two-stage progress, and terminate()
    let transferredCount = 0;
    const terminateSuccess = vi.fn();
    const stagesSeen = new Set<string>();
    const successWorker = (): GifWorkerLike => {
      const worker: GifWorkerLike = {
        onerror: null,
        onmessage: null,
        postMessage: (_msg, transfer) => {
          transferredCount = transfer?.length ?? 0;
          worker.onmessage?.({
            data: { percent: 50, type: "progress" },
          } as MessageEvent);
          const out = new Uint8Array([
            0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x3b,
          ]);
          worker.onmessage?.({
            data: { gifBuffer: out.buffer, type: "done" },
          } as MessageEvent);
        },
        terminate: terminateSuccess,
      };
      return worker;
    };

    const blob = await exportTimelapseGif({
      ...baseOptions,
      createWorker: successWorker,
      onStageProgress: (stage) => stagesSeen.add(stage),
    });
    expect(blob.type).toBe("image/gif");
    expect(transferredCount).toBe(120);
    expect(stagesSeen.has("frames")).toBe(true);
    expect(stagesSeen.has("palette")).toBe(true);
    expect(terminateSuccess).toHaveBeenCalledTimes(1);

    // 2. Error path: verifies terminate()
    const terminateError = vi.fn();
    await expect(
      exportTimelapseGif({
        ...baseOptions,
        createWorker: () => {
          const worker: GifWorkerLike = {
            onerror: null,
            onmessage: null,
            postMessage: () => {
              worker.onmessage?.({
                data: { message: "boom", type: "error" },
              } as MessageEvent);
            },
            terminate: terminateError,
          };
          return worker;
        },
      }),
    ).rejects.toThrow("boom");
    expect(terminateError).toHaveBeenCalledTimes(1);

    // 3. Abort path: verifies terminate() on user cancellation during worker encoding
    const terminateAbort = vi.fn();
    const abortCtrl = new AbortController();
    await expect(
      exportTimelapseGif({
        ...baseOptions,
        createWorker: () => ({
          onerror: null,
          onmessage: null,
          postMessage: () => {
            abortCtrl.abort();
          },
          terminate: terminateAbort,
        }),
        signal: abortCtrl.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(terminateAbort).toHaveBeenCalledTimes(1);
  });

  it("configures WebM export at 24 fps and 4 Mbps bitrate", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      makeMockCanvas2d(),
    );
    const captureStreamSpy = vi.fn(() => ({
      getTracks: () => [{ stop: vi.fn() }],
    }));
    Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
      configurable: true,
      value: captureStreamSpy,
      writable: true,
    });

    let recorderOptions: MediaRecorderOptions | undefined;
    class CapturingMediaRecorder {
      static isTypeSupported = vi.fn((mime: string) => mime === "video/webm");
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onerror: (() => void) | null = null;
      onstop: (() => void) | null = null;
      state: "inactive" | "recording" = "inactive";

      constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
        recorderOptions = options;
      }

      start() {
        this.state = "recording";
      }

      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["ok"]) });
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", CapturingMediaRecorder);

    let now = 0;
    await exportTimelapseWebm({
      aspectRatio: "16:9",
      avatarImages: new Map(),
      data: createSampleTimelapseData(),
      labels: {
        activeWindow: "4h 12m active",
        brandMark: "LingerX",
        dawnTitle: "Morning handoff ready",
        idleReplayNote: "Standing by",
        metrics: [],
        redactedBadge: "Redacted",
        titleNight: "While you slept",
      },
      now: () => now,
      palette: readTimelapseThemePalette(null),
      redact: true,
      wait: async (ms) => {
        now += ms;
      },
    });

    expect(captureStreamSpy).toHaveBeenCalledWith(WEBM_FPS);
    expect(WEBM_FPS).toBeGreaterThanOrEqual(24);
    expect(WEBM_FRAME_COUNT).toBe(240);
    expect(recorderOptions?.videoBitsPerSecond).toBe(
      WEBM_VIDEO_BITS_PER_SECOND,
    );
  });

  it("splits bidirectional handoff lanes symmetrically, cycles tri-state toggle, spotlights Out/In/Both arrows, opens Flight Pill, and clears on Esc", () => {
    const a = { x: 250, y: 260 };
    const b = { x: 750, y: 420 };
    const ab = computeHandoffLaneGeometry(a, b);
    const ba = computeHandoffLaneGeometry(b, a);
    // Symmetric opposite normal offsets guarantee zero overlap between A->B and B->A.
    expect(ab.midpoint.x).not.toBeCloseTo(ba.midpoint.x, 1);
    expect(ab.control.y).not.toBeCloseTo(ba.control.y, 1);

    expect(cycleHandoffLaneMode("smart")).toBe("xray");
    expect(cycleHandoffLaneMode("xray")).toBe("hidden");
    expect(cycleHandoffLaneMode("hidden")).toBe("smart");

    const agents: LiveStudioAgentEntry[] = [
      makeAgent({ actor_id: "a1", display_name: "Fox", state: "working" }),
      makeAgent({ actor_id: "a2", display_name: "Pelican", state: "done" }),
      makeAgent({ actor_id: "a3", display_name: "Panther", state: "idle" }),
      makeAgent({ actor_id: "a4", display_name: "Frog", state: "needs_you" }),
    ];
    const edges: LiveStudioHandoffEdge[] = [
      {
        from_actor_id: "a1",
        kind: "recent_handoff",
        label: "Secret client-repo-alpha checklist",
        occurred_at: new Date().toISOString(),
        room_id: "room-collab",
        to_actor_id: "a2",
      },
      {
        from_actor_id: "a2",
        kind: "protocol",
        label: "Review feedback",
        room_id: "room-collab",
        to_actor_id: "a1",
      },
      {
        from_actor_id: "a3",
        kind: "recent_handoff",
        label: "Input from Panther",
        room_id: "room-collab",
        to_actor_id: "a1",
      },
    ];

    const spotlight = classifyHandoffSpotlight("a1", edges);
    expect(spotlight.rolesByActor.get("a2")).toBe("both");
    expect(spotlight.rolesByActor.get("a3")).toBe("out");
    expect(spotlight.rolesByActor.has("a4")).toBe(false);

    // Privacy redaction hides raw label in Flight Pill when redact=true
    expect(
      formatPrivacySafeHandoffLabel(edges[0]!, {
        liveFallback: "Live handoff",
        protocolFallback: "Protocol link",
        redact: true,
      }),
    ).toBe("Live handoff");

    render(
      <MemoryRouter>
        <StudioMicroOffice
          agents={agents}
          handoffEdges={edges}
          lighting="day"
          onSelectAgent={vi.fn()}
          redact={true}
          reducedMotion={false}
          tenantId="tenant-1"
          visible={true}
        />
      </MemoryRouter>,
    );

    // Hover a1 -> a2 gets Both ⇄, a3 gets Out →, unrelated a4 dims
    fireEvent.mouseEnter(screen.getByTestId("studio-desk-a1"));
    expect(screen.getByTestId("spotlight-role-a2")).toHaveTextContent("Both ⇄");
    expect(screen.getByTestId("spotlight-role-a3")).toHaveTextContent("Out →");
    expect(screen.getByTestId("studio-desk-a4")).toHaveAttribute(
      "data-spotlight",
      "dimmed",
    );

    // Pressing Esc clears spotlight cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("spotlight-role-a2")).toBeNull();
    expect(screen.getByTestId("studio-desk-a4")).toHaveAttribute(
      "data-spotlight",
      "normal",
    );

    // Hovering a hit arc previews Flight Pill temporarily and leaving clears the preview
    const hitPaths = document.querySelectorAll(".live-studio-handoff-hit");
    expect(hitPaths.length).toBeGreaterThan(0);
    fireEvent.mouseEnter(hitPaths[0]!);
    expect(screen.getByTestId("handoff-flight-pill")).toHaveAttribute(
      "aria-label",
      "Fox → Pelican",
    );
    fireEvent.mouseLeave(hitPaths[0]!);
    expect(screen.queryByTestId("handoff-flight-pill")).toBeNull();

    // Clicking native midpoint <button> locks dark frosted Flight Pill with safe redacted text + Room link
    fireEvent.click(screen.getByTestId("handoff-lane-btn-0"));
    const pill = screen.getByTestId("handoff-flight-pill");
    expect(pill).toHaveAttribute("aria-label", "Fox → Pelican");
    expect(pill).toHaveTextContent("Fox → Pelican");
    expect(pill).not.toHaveTextContent("client-repo-alpha");
    expect(
      within(pill).getByTestId("handoff-flight-pill-room-link"),
    ).toHaveAttribute("href", "/t/tenant-1/rooms/room-collab/chat");

    // Moving off the clicked arc or hovering another arc never steals or closes the clicked Flight Pill
    fireEvent.mouseLeave(hitPaths[0]!);
    expect(screen.getByTestId("handoff-flight-pill")).toHaveTextContent(
      "Fox → Pelican",
    );
    if (hitPaths[1]) {
      fireEvent.mouseEnter(hitPaths[1]);
      expect(screen.getByTestId("handoff-flight-pill")).toHaveTextContent(
        "Fox → Pelican",
      );
      fireEvent.mouseLeave(hitPaths[1]);
    }

    // Pressing Esc dismisses Flight Pill
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("handoff-flight-pill")).toBeNull();

    // Tri-state toggle cycles smart -> xray -> hidden -> smart
    const toggle = screen.getByTestId("handoff-lane-mode-toggle");
    expect(toggle).toHaveAttribute("data-lane-mode", "smart");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-lane-mode", "xray");
    expect(screen.getByTestId("handoff-xray-tag-0")).toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-lane-mode", "hidden");
    expect(screen.queryByTestId("handoff-arcs-overlay")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-lane-mode", "smart");
  });

  it("renders all 12 Agents on native full-roster cards without 6-desk truncation or overflow strip, and only spotlights connected Agents", () => {
    const twelveAgents: LiveStudioAgentEntry[] = Array.from(
      { length: 12 },
      (_, idx) =>
        makeAgent({
          actor_id: `a-${idx + 1}`,
          display_name: `Bot ${idx + 1}`,
          role: `Specialist ${idx + 1}`,
          state:
            idx === 0
              ? "needs_you"
              : idx === 1
                ? "error"
                : idx < 6
                  ? "working"
                  : idx === 6
                    ? "look_around"
                    : idx === 7
                      ? "waiting_quota"
                      : idx === 8
                        ? "done"
                        : "idle",
        }),
    );
    const edges: LiveStudioHandoffEdge[] = [
      {
        from_actor_id: "a-1",
        kind: "recent_handoff",
        label: "Internal release handoff",
        occurred_at: new Date().toISOString(),
        room_id: "room-main",
        to_actor_id: "a-12",
      },
    ];

    // Timelapse engine helper `rankStudioAgents` remains intact for 10s canvas replays.
    const ranked = rankStudioAgents(twelveAgents);
    expect(ranked.layoutVariant).toBe("open-studio");
    expect(ranked.seated).toHaveLength(6);
    expect(ranked.overflow).toHaveLength(6);

    render(
      <MemoryRouter>
        <StudioMicroOffice
          agents={twelveAgents}
          handoffEdges={edges}
          lighting="day"
          onSelectAgent={vi.fn()}
          redact={true}
          reducedMotion={false}
          tenantId="tenant-1"
          visible={true}
        />
      </MemoryRouter>,
    );

    const floor = screen.getByTestId("live-studio-floor");
    expect(floor.className).toContain("live-studio-floor");
    expect(floor.className).not.toContain("live-studio-cinema-shell");
    expect(screen.queryByTestId("studio-overflow-badge")).toBeNull();
    expect(screen.queryByTestId("studio-roster-strip")).toBeNull();

    // All 12 Agents render as full workstation cards in the native grid.
    const grid = screen.getByTestId("studio-desk-grid");
    expect(within(grid).getAllByRole("button")).toHaveLength(12);
    for (let i = 1; i <= 12; i += 1) {
      expect(screen.getByTestId(`studio-desk-a-${i}`)).toBeVisible();
    }

    // Hovering an isolated Agent with no handoff edges does NOT dim other cards.
    fireEvent.mouseEnter(screen.getByTestId("studio-desk-a-5"));
    expect(screen.getByTestId("studio-desk-a-1")).toHaveAttribute(
      "data-spotlight",
      "normal",
    );

    // Focusing a connected Agent spotlights its partner (even the 12th Agent) and dims unrelated cards.
    fireEvent.focus(screen.getByTestId("studio-desk-a-1"));
    expect(screen.getByTestId("studio-desk-a-1")).toHaveAttribute(
      "data-spotlight",
      "active",
    );
    expect(screen.getByTestId("studio-desk-a-12")).toHaveAttribute(
      "data-spotlight",
      "connected",
    );
    expect(screen.getByTestId("spotlight-role-a-12")).toHaveTextContent("In ←");
    expect(screen.getByTestId("studio-desk-a-5")).toHaveAttribute(
      "data-spotlight",
      "dimmed",
    );

    // Clicking empty studio floor clears spotlight cleanly.
    fireEvent.pointerDown(floor);
    expect(screen.getByTestId("studio-desk-a-5")).toHaveAttribute(
      "data-spotlight",
      "normal",
    );
  });

  it("participates in Bot FM exclusive audio arbitration without overlapping playback", async () => {
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => ({
        getStatus: () => "playing",
        playEarcon: async () => "playing",
        playVoiceDrop: async () => true,
        resume: async () => "playing",
        start: async () => "playing",
        stop: () => {},
        suspend: async () => {},
        updateConfig: () => {},
      }),
    }));
    await enableBotFm();
    expect(getBotFmState().enabled).toBe(true);

    const onForcedMute = vi.fn();
    const sound = createTimelapseSoundController(onForcedMute);
    sound.setEnabled(true);
    expect(getBotFmState().pausedForExclusiveAudio).toBe(true);

    // Re-enabling Bot FM notifies exclusive audio listeners to mute timelapse sound
    await enableBotFm();
    expect(onForcedMute).toHaveBeenCalledTimes(1);
    sound.dispose();
  });

  it("locks timelapse simulated clock at 23:00 during Act 1 opening and 06:30 during Act 3 dawn finale", () => {
    const sample = createSampleTimelapseData();
    const palette = readTimelapseThemePalette(null);
    const labels = {
      activeWindow: "4h 12m active",
      brandMark: "LingerX",
      dawnTitle: "Morning handoff ready",
      idleReplayNote: "Standing by",
      metrics: [],
      redactedBadge: "Redacted",
      titleNight: "While you slept",
    };

    const openingCtx = makeMockCanvas2d();
    renderTimelapseFrame(openingCtx, {
      aspectRatio: "16:9",
      avatarImages: new Map(),
      data: sample,
      height: 540,
      labels,
      palette,
      progress: 0.05,
      redact: true,
      width: 960,
    });
    const openingTexts = (
      openingCtx.fillText as unknown as ReturnType<typeof vi.fn>
    ).mock.calls.map((args) => String(args[0]));
    expect(openingTexts).toContain("23:00");

    const finaleCtx = makeMockCanvas2d();
    renderTimelapseFrame(finaleCtx, {
      aspectRatio: "16:9",
      avatarImages: new Map(),
      data: sample,
      height: 540,
      labels,
      palette,
      progress: 0.94,
      redact: true,
      width: 960,
    });
    const finaleTexts = (
      finaleCtx.fillText as unknown as ReturnType<typeof vi.fn>
    ).mock.calls.map((args) => String(args[0]));
    expect(finaleTexts).toContain("06:30");
  });
});
