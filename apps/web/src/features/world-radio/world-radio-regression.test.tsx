import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BotFmMiniBar } from "@/features/bot-fm/bot-fm-mini-bar";
import { getBotFmState, resetBotFmForTest } from "@/features/bot-fm/store";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import {
  readPageTargets,
  runPageAction,
} from "@/features/rooms/chat/voice-mode/live/voice-live-page-tools";
import { resetVoiceUiForTest } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setWorldRadioFetchForTest } from "@/features/teamhub/world-radio-client";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { buildAiTuneChips } from "./ai-tuner";
import {
  FALLBACK_SEED_STATIONS,
  normalizeWorldRadioPlaceName,
  resetWorldRadioCatalogCacheForTest,
} from "./catalog";
import { formatWorldRadioCityLabel } from "./geo-math";
import {
  applyWorldRadioAiTunePrompt,
  clearWorldRadioAiTune,
  getWorldRadioState,
  initWorldRadioSession,
  resetWorldRadioForTest,
  setWorldRadioAudioEngineFactoryForTest,
  setWorldRadioCountryLock,
  setWorldRadioMuted,
  setWorldRadioPopoverOpen,
  setWorldRadioSourceMode,
  startWorldRadioBreak,
  toggleWorldRadioPlayback,
  tuneWorldRadioStation,
} from "./store";
import {
  formatDesktopRecallReason,
  formatDesktopWeatherLabel,
  syncWorldRadioDesktopSnapshot,
} from "./store-helpers";
import type { WorldRadioDesktopState, WorldRadioStation } from "./types";
import {
  createWorldRadioAudioEngine,
  type WorldRadioAudioEngine,
  type WorldRadioAudioEngineStatus,
} from "./world-radio-audio-engine";
import { WorldRadioGlobe } from "./world-radio-globe";
import { WorldRadioMiniBarEnhancement } from "./world-radio-mini-bar-strip";
import { WorldRadioPage } from "./world-radio-page";
import { WorldRadioPopover } from "./world-radio-popover";
import {
  formatWorldRadioPostcardCopy,
  renderWorldRadioPostcard,
} from "./world-radio-postcard";
import { readWorldRadioPreferences } from "./world-radio-storage";

function capturePostcard() {
  const draws: { text: string; y: number }[] = [];
  const fakeCtx = {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    arc: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    clip: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    createPattern: vi.fn(() => null),
    createImageData: vi.fn((w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4),
    })),
    putImageData: vi.fn(),
    measureText: vi.fn((txt: string) => ({ width: txt.length * 8 })),
    fillText: vi.fn((text: string, _x: number, y: number) => {
      draws.push({ text, y });
    }),
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "alphabetic",
  };

  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "getContext").mockReturnValue(
    fakeCtx as unknown as CanvasRenderingContext2D,
  );
  return { canvas, draws };
}

function makeTestStation(
  id: string,
  name: string,
  countryCode = "JP",
): WorldRadioStation {
  return {
    id,
    name,
    url: `https://streams.example.test/${id}.mp3`,
    countryCode,
    city: countryCode === "JP" ? "Tokyo" : "Paris",
    lat: 35.68,
    lon: 139.69,
    languages: ["ja"],
    tags: ["jazz"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  };
}

/**
 * Simulates a singleton audio engine with realistic first-byte latency where a
 * new `playStream` aborts the previous in-flight stream, and calling `pause()`
 * kills the currently active stream (reproducing the exact #1128 trigger).
 */
function createDelayedSingletonAudioEngine(firstByteDelayMs = 350) {
  let status: WorldRadioAudioEngineStatus = "off";
  let activeGen = 0;
  let cancelActive: (() => void) | null = null;

  const calls = {
    playStream: [] as string[],
    pause: 0,
    suspendSync: 0,
  };

  const engine: WorldRadioAudioEngine & { readonly calls: typeof calls } = {
    calls,
    playStream(url) {
      calls.playStream.push(url);
      const myGen = ++activeGen;
      status = "buffering";
      if (cancelActive) {
        const abortPrev = cancelActive;
        cancelActive = null;
        // Mirror HTMLAudio teardown aborting the prior play() asynchronously.
        queueMicrotask(abortPrev);
      }

      return new Promise<boolean>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (cancelActive === abort) cancelActive = null;
          if (myGen !== activeGen) {
            resolve(false);
            return;
          }
          status = "playing";
          resolve(true);
        }, firstByteDelayMs);

        const abort = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(false);
        };
        cancelActive = abort;
      });
    },
    pause() {
      calls.pause += 1;
      activeGen += 1;
      if (cancelActive) {
        const abortCur = cancelActive;
        cancelActive = null;
        abortCur();
      }
      if (status !== "off") status = "paused";
    },
    async resume() {
      status = "playing";
      return true;
    },
    stop() {
      activeGen += 1;
      if (cancelActive) {
        const abortCur = cancelActive;
        cancelActive = null;
        abortCur();
      }
      status = "off";
    },
    suspendSync() {
      calls.suspendSync += 1;
      activeGen += 1;
      if (cancelActive) {
        const abortCur = cancelActive;
        cancelActive = null;
        abortCur();
      }
      if (status !== "off") status = "paused";
    },
    setVolume: vi.fn(),
    setMuted: vi.fn(),
    setDuckFactor: vi.fn(),
    duck: vi.fn(),
    unduck: vi.fn(),
    async fadeOutAndPause() {
      status = "paused";
    },
    playTuningStatic: vi.fn(),
    playDetentClick: vi.fn(),
    playCalmChime: vi.fn(),
    async playVoiceDrop() {
      return true;
    },
    getSpectrum4: () => [0, 0, 0, 0],
    getRecentBufferFillRatio: () => 0,
    captureRecentWavBase64: () => null,
    clearVolatileBuffer: vi.fn(),
    getStatus: () => status,
  };

  return engine;
}

describe("World Radio regressions (#1128 audio race & #1100 1Hz canvas/i18n/A11y)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLanguageForTest();
    resetWorldRadioForTest();
    resetBotFmForTest();
    resetWorldRadioCatalogCacheForTest();
    setWorldRadioFetchForTest(null);
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    cleanup();
    resetVoiceUiForTest();
    resetLanguageForTest();
    resetWorldRadioForTest();
    resetBotFmForTest();
    setWorldRadioAudioEngineFactoryForTest(null);
    setWorldRadioFetchForTest(null);
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  it.each([
    ["zh-CN", true, "Canberra ACT", "11:32", "11:32"],
    ["en", false, "Canberra ACT", "11:32", "11:32"],
    ["en", true, "Australia", "≈10:32", "Estimated time 10:32"],
    [
      "zh-CN",
      false,
      "New South Wales",
      "≈10:32",
      "\u4f30\u7b97\u65f6\u95f4 10:32",
    ],
    ["en", true, "Custom", "", ""],
  ] as const)(
    "shares the station clock across %s surfaces (embedded=%s, %s)",
    async (language, embedded, city, time, label) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-24T00:32:08Z"));
      await setLanguage(language);
      setWorldRadioFetchForTest(async (url) =>
        url === "/world-radio/catalog.v1.json.gz"
          ? new Response(null, { status: 404 })
          : Response.json({
              version: 1,
              tables: {
                countries: ["AU"],
                cities: [city],
                tags: [],
                languages: [],
                codecs: ["MP3"],
              },
              columns: {
                id: ["test-act"],
                name: ["TrustFM"],
                url: ["https://example.invalid/radio"],
                cc: [0],
                city: [0],
                lat: [city === "Custom" ? 0 : -35.28],
                lon: [city === "Custom" ? 0 : 149.13],
                langs: [[]],
                tags: [[]],
                codec: [0],
                bitrate: [128],
                httpsReady: [1],
              },
            }),
      );
      const synced: WorldRadioDesktopState[] = [];
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        worldRadio: {
          syncState: (payload: WorldRadioDesktopState) => synced.push(payload),
        },
      };
      render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
            <MemoryRouter>
              <WorldRadioPage embedded={embedded} tenantId="demo" />
              <WorldRadioMiniBarEnhancement tenantId="demo" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      const stage = screen.getByTestId("world-radio-stage");
      expect(
        await within(stage).findByRole("heading", { name: city }),
      ).toBeVisible();
      const bar = screen.getByTestId("world-radio-minibar-station");
      expect(bar).toHaveAccessibleDescription(
        label ? `${city} ${label}` : city,
      );
      fireEvent.click(bar);
      const popover = await screen.findByTestId("world-radio-popover");
      for (const surface of [stage, bar, popover]) {
        if (time) {
          expect(within(surface).getByText(time)).toBeVisible();
          if (label !== time)
            expect(within(surface).getByText(label)).toBeInTheDocument();
        } else expect(surface).not.toHaveTextContent(/\d{2}:\d{2}/u);
      }
      // The solar icon belongs to the reading. A missing location has neither.
      for (const icon of [
        stage.querySelector(".wr-masthead-city-row .wr-mono-meta svg"),
        popover.querySelector(
          ".wr-popover-body > .wr-popover-meta-row .wr-mono-meta svg",
        ),
      ]) {
        expect(Boolean(icon)).toBe(Boolean(time));
      }
      syncWorldRadioDesktopSnapshot(getWorldRadioState());
      // The HUD pill has room for the compact reading, including the estimate sign.
      expect(synced.at(-1)?.localTime).toBe(time);
      expect(getWorldRadioState().playbackStatus).toBe("off");
    },
  );

  it("never calls engine.pause() from superseded tune generations during 90ms rapid switches (#1128)", async () => {
    vi.useFakeTimers();
    const engine = createDelayedSingletonAudioEngine(350);
    setWorldRadioAudioEngineFactoryForTest(() => engine);
    initWorldRadioSession({ accountId: "acc-race-2", labEnabled: true });

    const stationA = makeTestStation("st-a", "Station Alpha");
    const stationB = makeTestStation("st-b", "Station Beta");

    const tuneA = tuneWorldRadioStation(stationA, { playStatic: false });
    await vi.advanceTimersByTimeAsync(90);

    const tuneB = tuneWorldRadioStation(stationB, { playStatic: false });
    await vi.advanceTimersByTimeAsync(400);

    const [okA, okB] = await Promise.all([tuneA, tuneB]);
    expect(okA).toBe(false);
    expect(okB).toBe(true);
    expect(engine.calls.pause).toBe(0);
    expect(engine.calls.playStream).toEqual([stationA.url, stationB.url]);
    expect(getWorldRadioState().currentStation?.id).toBe(stationB.id);
    expect(getWorldRadioState().playbackStatus).toBe("playing");
  });

  it("handles 3 rapid switches spaced 75ms apart under countryLock without false failover hops (#1128)", async () => {
    vi.useFakeTimers();
    const engine = createDelayedSingletonAudioEngine(350);
    setWorldRadioAudioEngineFactoryForTest(() => engine);
    initWorldRadioSession({ accountId: "acc-race-3", labEnabled: true });
    setWorldRadioCountryLock("JP");

    const stationA = makeTestStation("jp-a", "Tactac", "JP");
    const stationB = makeTestStation("jp-b", "Radio Leblon", "JP");
    const stationC = makeTestStation("jp-c", "Shibuya Jazz", "JP");

    const tuneA = tuneWorldRadioStation(stationA, { playStatic: false });
    await vi.advanceTimersByTimeAsync(75);
    const tuneB = tuneWorldRadioStation(stationB, { playStatic: false });
    await vi.advanceTimersByTimeAsync(75);
    const tuneC = tuneWorldRadioStation(stationC, { playStatic: false });
    await vi.advanceTimersByTimeAsync(450);

    const [okA, okB, okC] = await Promise.all([tuneA, tuneB, tuneC]);
    expect(okA).toBe(false);
    expect(okB).toBe(false);
    expect(okC).toBe(true);
    expect(engine.calls.pause).toBe(0);
    expect(engine.calls.playStream).toEqual([
      stationA.url,
      stationB.url,
      stationC.url,
    ]);
    expect(getWorldRadioState().currentStation?.id).toBe(stationC.id);
    expect(getWorldRadioState().playbackStatus).toBe("playing");
  });

  it("isolates superseded audio elements and timers inside createWorldRadioAudioEngine (#1128)", async () => {
    vi.useFakeTimers();
    interface FakeAudioInstance {
      src: string;
      preload: string;
      crossOrigin: string | null;
      muted: boolean;
      volume: number;
      paused: boolean;
      readyState: number;
      onplaying: (() => void) | null;
      oncanplay: (() => void) | null;
      onerror: (() => void) | null;
      onstalled: (() => void) | null;
      pause: ReturnType<typeof vi.fn>;
      removeAttribute: ReturnType<typeof vi.fn>;
      load: ReturnType<typeof vi.fn>;
      play: () => Promise<void>;
      rejectPlay: (err: Error) => void;
      triggerPlaying: () => void;
    }

    const instances: FakeAudioInstance[] = [];
    const OriginalAudio = globalThis.Audio;

    class MockAudio implements FakeAudioInstance {
      src = "";
      preload = "";
      crossOrigin: string | null = null;
      muted = false;
      volume = 1;
      paused = true;
      readyState = 0;
      onplaying: (() => void) | null = null;
      oncanplay: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onstalled: (() => void) | null = null;
      pause = vi.fn(() => {
        this.paused = true;
      });
      removeAttribute = vi.fn();
      load = vi.fn();
      private rejectFn: ((err: Error) => void) | null = null;

      constructor() {
        instances.push(this);
      }

      play(): Promise<void> {
        this.paused = false;
        return new Promise<void>((_resolve, reject) => {
          this.rejectFn = reject;
        });
      }

      rejectPlay(err: Error) {
        this.rejectFn?.(err);
      }

      triggerPlaying() {
        this.paused = false;
        this.readyState = 4;
        this.onplaying?.();
      }
    }

    (globalThis as { Audio: unknown }).Audio = MockAudio;
    try {
      const streamErrors: string[] = [];
      const engine = createWorldRadioAudioEngine({
        onStreamError: (reason) => streamErrors.push(reason),
      });

      const first = engine.playStream("https://streams.example.test/one.mp3", {
        useCors: false,
        timeoutMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(80);

      const second = engine.playStream("https://streams.example.test/two.mp3", {
        useCors: false,
        timeoutMs: 1_000,
      });
      // Late AbortError rejection from superseded first element must NOT clear second's timer or emit an error.
      instances[0]!.rejectPlay(new Error("AbortError"));
      await Promise.resolve();

      expect(await first).toBe(false);
      expect(streamErrors).toEqual([]);

      // Second stream succeeds cleanly when its playing event arrives.
      instances[1]!.triggerPlaying();
      expect(await second).toBe(true);
      expect(engine.getStatus()).toBe("playing");

      // A superseded fadeOutAndPause must not pause a newly started third stream.
      const fadePromise = engine.fadeOutAndPause(500);
      await vi.advanceTimersByTimeAsync(100);
      const third = engine.playStream(
        "https://streams.example.test/three.mp3",
        {
          useCors: false,
          timeoutMs: 1_000,
        },
      );
      instances[2]!.triggerPlaying();
      expect(await third).toBe(true);
      await vi.advanceTimersByTimeAsync(600);
      await fadePromise;
      expect(engine.getStatus()).toBe("playing");
    } finally {
      (globalThis as { Audio: unknown }).Audio = OriginalAudio;
    }
  });

  it("keeps WorldRadioGlobe Canvas and ResizeObserver alive with 0 teardown delta across 5s of 1Hz ticks (#1100)", async () => {
    vi.useFakeTimers();
    const mockEngine = createDelayedSingletonAudioEngine(10);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);

    let canvasZeroCount = 0;
    let roDisconnectCount = 0;

    const widthDescriptor = Object.getOwnPropertyDescriptor(
      HTMLCanvasElement.prototype,
      "width",
    )!;
    Object.defineProperty(HTMLCanvasElement.prototype, "width", {
      configurable: true,
      get() {
        return widthDescriptor.get?.call(this) ?? 0;
      },
      set(val: number) {
        if (val === 0) canvasZeroCount += 1;
        widthDescriptor.set?.call(this, val);
      },
    });

    const OriginalResizeObserver = globalThis.ResizeObserver;
    class TrackingResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn(() => {
        roDisconnectCount += 1;
      });
    }
    (globalThis as { ResizeObserver: unknown }).ResizeObserver =
      TrackingResizeObserver;

    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const runtime = createTestTeamHubRuntime();

      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-a/radio?break=5"]}>
              <Routes>
                <Route element={<WorldRadioPage />} path="/t/:tenantId/radio" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      // Flush initial mount effects and capture baseline counters.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      const baselineCanvasZero = canvasZeroCount;
      const baselineRoDisconnect = roDisconnectCount;

      // Advance 5 full seconds (5 x 1Hz clock ticks, covering the 3,600ms Chaos QA soak).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(canvasZeroCount - baselineCanvasZero).toBe(0);
      expect(roDisconnectCount - baselineRoDisconnect).toBe(0);

      // Unmount must still perform clean zero-leak teardown.
      view.unmount();
      expect(canvasZeroCount - baselineCanvasZero).toBeGreaterThanOrEqual(1);
      expect(roDisconnectCount - baselineRoDisconnect).toBeGreaterThanOrEqual(
        1,
      );
    } finally {
      Object.defineProperty(
        HTMLCanvasElement.prototype,
        "width",
        widthDescriptor,
      );
      (globalThis as { ResizeObserver: unknown }).ResizeObserver =
        OriginalResizeObserver;
    }
  });

  it("does not teardown Canvas or ResizeObserver when WorldRadioGlobe receives fresh stations references (#1100)", () => {
    let canvasZeroCount = 0;
    let roDisconnectCount = 0;

    const widthDescriptor = Object.getOwnPropertyDescriptor(
      HTMLCanvasElement.prototype,
      "width",
    )!;
    Object.defineProperty(HTMLCanvasElement.prototype, "width", {
      configurable: true,
      get() {
        return widthDescriptor.get?.call(this) ?? 0;
      },
      set(val: number) {
        if (val === 0) canvasZeroCount += 1;
        widthDescriptor.set?.call(this, val);
      },
    });

    const OriginalResizeObserver = globalThis.ResizeObserver;
    class TrackingResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn(() => {
        roDisconnectCount += 1;
      });
    }
    (globalThis as { ResizeObserver: unknown }).ResizeObserver =
      TrackingResizeObserver;

    try {
      const view = render(
        <WorldRadioGlobe
          active
          activeStation={FALLBACK_SEED_STATIONS[0]!}
          ariaLabel="Globe"
          stations={[...FALLBACK_SEED_STATIONS]}
          theme="nocturne-brass"
        />,
      );

      const baseZero = canvasZeroCount;
      const baseDisconnect = roDisconnectCount;

      for (let i = 0; i < 4; i += 1) {
        view.rerender(
          <WorldRadioGlobe
            active
            activeStation={FALLBACK_SEED_STATIONS[i % 2]!}
            ariaLabel="Globe"
            countryLock={i % 2 === 0 ? "JP" : null}
            stations={[...FALLBACK_SEED_STATIONS]}
            theme={i % 2 === 0 ? "dotscape-glass" : "nocturne-brass"}
          />,
        );
      }

      expect(canvasZeroCount - baseZero).toBe(0);
      expect(roDisconnectCount - baseDisconnect).toBe(0);

      // Deactivating the globe still releases the Canvas backing store and ResizeObserver.
      view.rerender(
        <WorldRadioGlobe
          active={false}
          activeStation={FALLBACK_SEED_STATIONS[0]!}
          ariaLabel="Globe"
          stations={[...FALLBACK_SEED_STATIONS]}
          theme="nocturne-brass"
        />,
      );
      expect(canvasZeroCount - baseZero).toBeGreaterThanOrEqual(1);
      expect(roDisconnectCount - baseDisconnect).toBeGreaterThanOrEqual(1);
    } finally {
      Object.defineProperty(
        HTMLCanvasElement.prototype,
        "width",
        widthDescriptor,
      );
      (globalThis as { ResizeObserver: unknown }).ResizeObserver =
        OriginalResizeObserver;
    }
  });

  it("localizes AI-tune filter chips in zh-CN and exposes accessible names on all role=radio controls + layered vernier DOM (#1100)", async () => {
    await setLanguage("zh-CN");

    const filter = {
      localHourMin: 22,
      localHourMax: 4,
      tags: ["jazz", "ambient"],
      countries: ["JP"],
      includeLanguages: ["ja"],
      excludeLanguages: ["en", "zh"],
    };

    const zhChips = buildAiTuneChips(filter, "zh-CN");
    const zhLabels = zhChips.map((chip) => chip.label);
    expect(zhLabels).toContain("\u5f53\u5730 22:00\u201304:00");
    expect(zhLabels).toContain("\u7235\u58eb");
    expect(zhLabels).toContain("\u6c1b\u56f4");
    expect(zhLabels).toContain("\u65e5\u672c");
    expect(zhLabels.some((label) => label.startsWith("\u8bed\u79cd "))).toBe(
      true,
    );
    expect(zhLabels.some((label) => label.startsWith("\u6392\u9664 "))).toBe(
      true,
    );
    for (const label of zhLabels) {
      expect(label).not.toMatch(/\b(?:Local|Jazz|Ambient|Lang|Exclude)\b/u);
    }

    const enLabels = buildAiTuneChips(filter, "en").map((chip) => chip.label);
    expect(enLabels).toContain("Local 22:00\u201304:00");
    expect(enLabels).toContain("Jazz");
    expect(enLabels).toContain("Lang JA");
    expect(enLabels).toContain("Exclude EN/ZH");

    // Verify rendered WorldRadioPage in zh-CN: AI chips, all 5 role=radio accessible names, and layered vernier DOM.
    const mockEngine = createDelayedSingletonAudioEngine(10);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/radio"]}>
            <Routes>
              <Route element={<WorldRadioPage />} path="/t/:tenantId/radio" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("world-radio-stage")).toBeVisible();

    // All 5 role="radio" buttons (3 globe theme swatches + 2 icon-only audio source buttons) must have non-empty aria-label & title.
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(5);
    for (const radioEl of radios) {
      expect(radioEl.getAttribute("aria-label")?.trim().length).toBeGreaterThan(
        0,
      );
      expect(radioEl.getAttribute("title")?.trim().length).toBeGreaterThan(0);
    }
    const sourceLabels = radios
      .slice(3)
      .map((el) => el.getAttribute("aria-label"));
    expect(sourceLabels).toEqual([
      "\u8fdc\u65b9\u7535\u6ce2",
      "\u672c\u5730\u6c1b\u56f4",
    ]);

    // Vernier dial separates top label header (.wr-vernier-head) from lower track (.wr-vernier-track) containing the needle.
    const dial = screen.getByTestId("world-radio-vernier-dial");
    const head = dial.querySelector(".wr-vernier-head");
    const track = dial.querySelector(".wr-vernier-track");
    const needle = dial.querySelector(".wr-vernier-needle");
    expect(head?.querySelector(".wr-vernier-readout")).not.toBeNull();
    expect(head?.querySelector(".wr-vernier-band")).not.toBeNull();
    expect(track?.contains(needle)).toBe(true);
    expect(head?.contains(needle)).toBe(false);

    // Submitting a zh-CN AI-tune prompt renders localized Chinese filter chips.
    const input = screen.getByTestId("world-radio-ai-tuner-input");
    fireEvent.change(input, {
      target: { value: "\u4e1c\u4eac\u6df1\u591c\u7235\u58eb" },
    });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => {
      expect(screen.getByTestId("world-radio-ai-chips")).toBeInTheDocument();
    });
    const chipRow = screen.getByTestId("world-radio-ai-chips");
    expect(chipRow.textContent).toContain("\u5f53\u5730 22:00\u201304:00");
    expect(chipRow.textContent).toContain("\u7235\u58eb");
    expect(chipRow.textContent).toContain("\u65e5\u672c");
    expect(chipRow.textContent).not.toMatch(/\b(?:Local|Jazz|Lang|Exclude)\b/u);
  });

  it("keeps 390px mobile mini-bar overflow-contained, syncs mute in 1 click, and preserves resumable paused mini-bar + popover cleanup (#1127)", async () => {
    const mockEngine = createDelayedSingletonAudioEngine(10);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-1/chat"]}>
          <BotFmMiniBar tenantId="tenant-a" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Tune pure World Radio (Bot FM itself was never started: botFm.hasActiveSession === false).
    await act(async () => {
      initWorldRadioSession({ accountId: "acc-1127", labEnabled: true });
      await tuneWorldRadioStation(FALLBACK_SEED_STATIONS[0]!, {
        playStatic: false,
      });
    });

    const miniBar = await screen.findByTestId("bot-fm-mini-bar");
    expect(miniBar).toHaveAccessibleName("World Radio companion audio bar");
    expect(
      within(miniBar).getByRole("link", { name: "Open full view" }),
    ).toHaveAttribute("href", "/t/tenant-a/radio");
    expect(miniBar).toHaveClass("overflow-hidden");
    expect(miniBar).toHaveClass("min-w-0");
    expect(miniBar).toHaveClass("max-w-full");

    const playbackButton = within(miniBar).getByRole("button", {
      name: "Pause World Radio",
    });
    const stationBtn = await screen.findByTestId("world-radio-minibar-station");
    expect(
      screen.getByTestId("world-radio-transparency-pill"),
    ).toHaveTextContent(/↓ [0-9]+ kbps/u);
    expect(stationBtn.parentElement).toHaveClass("overflow-hidden");
    expect(stationBtn.parentElement).toHaveClass("min-w-0");

    // Verify CSS enforces overflow clipping & narrow-viewport collapse of non-core badges.
    const cssPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../app/world-radio.css",
    );
    const css = readFileSync(cssPath, "utf8");
    expect(css).toMatch(
      /\.wr-minibar-station-btn\s*\{[^}]*overflow:\s*hidden/u,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*767\.98px\)[\s\S]*\.wr-minibar-pill\s*\{\s*display:\s*none/u,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*640px\)[\s\S]*\.wr-minibar-secondary-btn\s*\{\s*display:\s*none/u,
    );

    // 1. Mute on /radio stage -> mini-bar reflects muted state immediately and unmutes in ONE click.
    act(() => {
      setWorldRadioMuted(true);
    });
    expect(getWorldRadioState().muted).toBe(true);
    expect(getBotFmState().muted).toBe(true);

    const muteBtn = screen.getByRole("button", { name: "Unmute World Radio" });
    expect(muteBtn).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(muteBtn);
    expect(getWorldRadioState().muted).toBe(false);
    expect(getBotFmState().muted).toBe(false);
    expect(
      screen.getByRole("button", { name: "Mute World Radio" }),
    ).toHaveAttribute("aria-pressed", "false");

    // 2. Open Popover in pure World Radio mode and click Pause inside Popover:
    // mini-bar MUST stay mounted with a Play resume button and Dismiss button.
    act(() => {
      setWorldRadioPopoverOpen(true);
    });
    const popover = await screen.findByTestId("world-radio-popover");
    expect(popover).toBeVisible();

    const popoverPauseBtn = within(popover).getByRole("button", {
      name: "Pause World Radio",
    });
    fireEvent.click(popoverPauseBtn);

    expect(getWorldRadioState().playbackStatus).toBe("paused");
    expect(getBotFmState().worldRadioActive).toBe(false);
    expect(getBotFmState().worldRadioHasSession).toBe(true);
    expect(screen.getByTestId("bot-fm-mini-bar")).toBeVisible();
    expect(screen.getByTestId("bot-fm-mini-bar")).toHaveAttribute(
      "data-bot-fm-status",
      "paused",
    );

    // Clicking primary Play on the paused pure-World-Radio mini-bar resumes World Radio (NOT Bot FM).
    expect(
      screen.getByTestId("world-radio-transparency-pill"),
    ).toHaveTextContent("↓ 0 B · ↑ 0 B");
    expect(playbackButton).toHaveAccessibleName("Play World Radio");
    await act(async () => {
      fireEvent.click(playbackButton);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(getWorldRadioState().playbackStatus).toBe("playing");
    expect(getBotFmState().enabled).toBe(false);

    // Pause again, then click Dismiss (X): unmounts mini-bar AND resets popoverOpen to false.
    fireEvent.click(
      within(popover).getByRole("button", { name: "Pause World Radio" }),
    );
    const dismissBtn = screen.getByRole("button", {
      name: "Hide World Radio bar",
    });
    fireEvent.click(dismissBtn);
    expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();
    expect(getWorldRadioState().popoverOpen).toBe(false);

    // Resuming via global shortcut MUST NOT unexpectedly reopen the old Popover.
    await act(async () => {
      window.dispatchEvent(new Event("linger:world-radio-toggle"));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(await screen.findByTestId("bot-fm-mini-bar")).toBeVisible();
    expect(getWorldRadioState().popoverOpen).toBe(false);
    expect(screen.queryByTestId("world-radio-popover")).toBeNull();
  });

  it("keeps entire graphemes at the postcard title width limit", async () => {
    const { canvas, draws } = capturePostcard();
    // The test canvas allows 66 UTF-16 units including the ellipsis.
    const prefix = "a".repeat(64);
    await renderWorldRadioPostcard(canvas, {
      station: makeTestStation("sample", prefix + "🚀 FM"),
      icyTitle: prefix + "e\u0301 broadcast",
      format: "landscape",
      theme: "porcelain-ink",
      locale: "en",
      exploredCountriesCount: 1,
    });
    expect(
      draws
        .filter(({ text }) => text.startsWith(prefix))
        .map(({ text }) => text),
    ).toEqual([prefix + "…", prefix + "…"]);
  });

  it.each(["landscape", "portrait"] as const)(
    "keeps %s postcard times, dates and telemetry together",
    async (format) => {
      const { canvas, draws } = capturePostcard();
      const station = {
        ...makeTestStation("act", "Sample FM", "AU"),
        city: "Canberra ACT",
        lat: -35.28,
        lon: 149.13,
      };
      for (const [place, time, stamp] of [
        [station, "00:32", "2026.12.25"],
        [{ ...station, city: "Australia" }, "≈23:32", null],
        [
          { ...station, city: "Custom", custom: true, lat: 0, lon: 0 },
          null,
          null,
        ],
      ] as const) {
        draws.length = 0;
        await renderWorldRadioPostcard(canvas, {
          station: place,
          format,
          theme: "porcelain-ink",
          locale: "en",
          exploredCountriesCount: 1,
          now: new Date("2026-12-24T13:32:00Z"),
        });
        const clock = draws.find(({ text }) =>
          /^(?:≈)?\d{2}:\d{2}$/u.test(text),
        );
        expect(clock?.text ?? null).toBe(time);
        const all = draws.map(({ text }) => text).join("");
        if (stamp) expect(all).toContain(stamp);
        else expect(all).not.toMatch(/\d{4}\.\d{2}\.\d{2}/u);
        const telemetry = draws.find(({ text }) => text.includes("kbps"))!;
        if (clock) expect(telemetry.y).toBeGreaterThan(clock.y);
        else
          expect(telemetry.y).toBeLessThan(format === "landscape" ? 386 : 1172);
        expect(canvas.getAttribute("aria-description")).toBe(
          time === "≈23:32" ? "Estimated time 23:32" : time,
        );
      }
    },
  );

  it("localizes travel postcard canvas text and Desktop HUD weather/recall/bitrate payloads (#1127)", async () => {
    // 1. Travel postcard copy & English singular/plural grammar
    const enSingle = formatWorldRadioPostcardCopy("en", 1, "2026.12.14");
    expect(enSingle.sealTop).toBe("LINGERX WORLD RADIO");
    expect(enSingle.sealBottom).toBe("1 COUNTRY \u00b7 2026.12.14");
    expect(enSingle.dispatchLabel).toBe("ARCHIVAL DISPATCH");

    const enPlural = formatWorldRadioPostcardCopy("en", 5, "2026.12.14");
    expect(enPlural.sealBottom).toBe("5 COUNTRIES \u00b7 2026.12.14");

    const zhCopy = formatWorldRadioPostcardCopy("zh-CN", 1, "2026.12.14");
    expect(zhCopy.sealTop).toBe("LingerX \u00b7 \u8fdc\u65b9\u7535\u6ce2");
    expect(zhCopy.sealBottom).toBe(
      "\u5df2\u62b5\u8fbe 1 \u56fd \u00b7 2026.12.14",
    );
    expect(zhCopy.dispatchLabel).toBe("\u8fdc\u65b9\u7535\u6ce2\u90ae\u6233");
    expect(zhCopy.footerAttribution).toBe(
      "LingerX \u00b7 \u8fdc\u65b9\u7535\u6ce2\u56fe\u96c6",
    );

    const { canvas, draws } = capturePostcard();

    await renderWorldRadioPostcard(canvas, {
      station: FALLBACK_SEED_STATIONS[0]!,
      theme: "nocturne-brass",
      format: "landscape",
      exploredCountriesCount: 1,
      locale: "zh-CN",
      weatherLabel: "18\u00b0C \u6674\u6717",
      now: new Date("2026-12-14T12:00:00Z"),
    });

    const drawnTexts = draws.map(({ text }) => text);
    const combined = drawnTexts.join("");
    expect(drawnTexts).toContain("21:00");
    expect(combined).toContain("\u8fdc\u65b9\u7535\u6ce2\u90ae\u6233");
    expect(combined).toContain(
      "LingerX \u00b7 \u8fdc\u65b9\u7535\u6ce2\u56fe\u96c6",
    );
    expect(combined).toContain("\u5df2\u62b5\u8fbe 1 \u56fd");
    expect(combined).not.toContain("LINGERX WORLD RADIO");
    expect(combined).not.toContain("COUNTRIES");
    expect(combined).not.toContain("ARCHIVAL DISPATCH");

    // 2. Desktop snapshot helpers localize weather + recall enum + bitrate in zh-CN & en.
    expect(formatDesktopWeatherLabel(18, 0, "zh-CN")).toBe(
      "18\u00b0C \u6674\u6717",
    );
    expect(formatDesktopWeatherLabel(18, 0, "en")).toBe("18\u00b0C Clear");
    expect(formatDesktopRecallReason("agent_completed", "zh-CN")).toBe(
      "\u4f60\u7684 Agent \u5df2\u5b8c\u6210\u4efb\u52a1",
    );
    expect(formatDesktopRecallReason("agent_completed", "en")).toBe(
      "Your Agent finished its task",
    );

    await setLanguage("zh-CN");
    const synced: WorldRadioDesktopState[] = [];
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      worldRadio: {
        syncState: (payload: WorldRadioDesktopState) => {
          synced.push(payload);
        },
      },
    };
    const baseState = getWorldRadioState();
    const st = FALLBACK_SEED_STATIONS[0]!;
    syncWorldRadioDesktopSnapshot({
      ...baseState,
      labEnabled: true,
      currentStation: st,
      playbackStatus: "playing",
      streamBitrateKbps: 128,
      weatherByStationId: {
        [st.id]: {
          temperatureC: 18,
          weatherCode: 0,
          isDay: true,
          fetchedAtMs: Date.now(),
        },
      },
      breakState: {
        ...baseState.breakState,
        active: false,
        recalled: true,
        recallReason: "agent_completed",
      },
    });
    expect(synced).toHaveLength(1);
    expect(synced[0]!.bitrateKbps).toBe(128);
    expect(synced[0]!.weatherLabel).toBe("18\u00b0C \u6674\u6717");
    expect(synced[0]!.breakMode?.recallReason).toBe(
      "\u4f60\u7684 Agent \u5df2\u5b8c\u6210\u4efb\u52a1",
    );
  });

  it("lets embedded /briefing World Radio grow cleanly without bottom overflow clipping or DPR canvas feedback (#1156)", () => {
    const cssPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../app/world-radio.css",
    );
    const css = readFileSync(cssPath, "utf8");

    const embeddedBlock = css.match(/\.wr-stage--embedded\s*\{([^}]*)\}/u)?.[1];
    expect(embeddedBlock).toBeDefined();
    expect(embeddedBlock).toMatch(/^\s*height:\s*auto\s*;/mu);
    expect(embeddedBlock).toMatch(
      /^\s*min-height:\s*min\(74vh,\s*720px\)\s*;/mu,
    );
    expect(embeddedBlock).toMatch(/^\s*overflow-y:\s*visible\s*;/mu);
    expect(embeddedBlock).toMatch(/^\s*overflow-x:\s*clip\s*;/mu);
    expect(embeddedBlock).not.toMatch(/^\s*height:\s*min\(/mu);

    const canvasBlock = css.match(/\.wr-globe-canvas\s*\{([^}]*)\}/u)?.[1];
    expect(canvasBlock).toBeDefined();
    expect(canvasBlock).toMatch(/position:\s*absolute\s*;/u);
    expect(canvasBlock).toMatch(/inset:\s*0\s*;/u);

    const heroBlock = css.match(/\.wr-stage-hero\s*\{([^}]*)\}/u)?.[1];
    expect(heroBlock).toBeDefined();
    expect(heroBlock).toMatch(/align-items:\s*stretch\s*;/u);

    expect(css).toMatch(
      /@media\s*\(max-width:\s*640px\)[\s\S]*\.wr-stage--embedded\s*\{\s*min-height:\s*0\s*;/u,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*640px\)[\s\S]*\.wr-stage--embedded\s+\.wr-dock-actions\s*\{\s*flex-wrap:\s*wrap\s*;/u,
    );
  });

  it("blocks concurrent AI Tuner requests in store and guards Escape during IME composition and inside BYO textarea (#1383)", async () => {
    let resolveAiTune!: (res: Response) => void;
    let aiTunePostCount = 0;
    const mockFetch = vi.fn<typeof fetch>((input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes("/world-radio/ai-tune")) {
        aiTunePostCount += 1;
        return new Promise<Response>((resolve) => {
          resolveAiTune = resolve;
        });
      }
      if (url.includes("/world-radio/health")) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: false }), { status: 404 }),
      );
    });
    setWorldRadioFetchForTest(mockFetch);
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      worldRadio: {
        getBridge: async () => ({
          baseUrl: "http://127.0.0.1:4199",
          token: "tok",
        }),
      },
    };
    initWorldRadioSession({ accountId: "acc-1383", labEnabled: true });

    const p1 = applyWorldRadioAiTunePrompt("Tokyo jazz");
    const p2 = applyWorldRadioAiTunePrompt("Tokyo jazz");
    expect(await p2).toBe(false);
    await waitFor(() => expect(aiTunePostCount).toBe(1));
    resolveAiTune(
      new Response(JSON.stringify({ ok: true, filter: { country: "JP" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await p1;

    // Render standalone WorldRadioPage with a BYO textarea and check IME & BYO Escape
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten-1/radio"]}>
            <Routes>
              <Route
                element={
                  <>
                    <WorldRadioPage tenantId="ten-1" />
                    <textarea
                      aria-label="BYO playlist draft"
                      className="wr-byo-textarea"
                      defaultValue="https://example.org/my-stream.mp3"
                    />
                  </>
                }
                path="/t/:tenantId/radio"
              />
              <Route
                element={<div data-testid="rooms-fallback">Rooms</div>}
                path="/t/:tenantId/rooms"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const byoTextarea = await screen.findByLabelText("BYO playlist draft");
    byoTextarea.focus();

    // IME composing Escape must NOT blur or navigate away
    fireEvent.keyDown(byoTextarea, { key: "Escape", isComposing: true });
    expect(document.activeElement).toBe(byoTextarea);
    expect(screen.queryByTestId("rooms-fallback")).toBeNull();

    // Non-composing Escape inside BYO textarea blurs without leaving /radio or losing draft
    fireEvent.keyDown(byoTextarea, { key: "Escape" });
    expect(screen.queryByTestId("rooms-fallback")).toBeNull();
    expect((byoTextarea as HTMLTextAreaElement).value).toBe(
      "https://example.org/my-stream.mp3",
    );
  });

  it.each([
    ["en", true, "AU", "Clear country filter (AU)", "Australia"],
    ["en", false, "JP", "Clear country filter (JP)", "Japan"],
    ["en", true, "AL", "Clear country filter (AL)", "Albania"],
    ["en", false, "BD", "Clear country filter (BD)", "Bangladesh"],
    ["en", true, "LB", "Clear country filter (LB)", "Lebanon"],
    [
      "en",
      false,
      "SH",
      "Clear country filter (SH)",
      new Intl.DisplayNames("en", { type: "region" }).of("SH"),
    ],
    [
      "zh-CN",
      true,
      "JP",
      "\u6e05\u9664\u65e5\u672c\uff08JP\uff09\u7b5b\u9009",
      undefined,
    ],
    [
      "zh-CN",
      false,
      "AU",
      "\u6e05\u9664\u6fb3\u5927\u5229\u4e9a\uff08AU\uff09\u7b5b\u9009",
      undefined,
    ],
    ["en", false, "AA", "Clear country filter (AA)", undefined],
    ["zh-CN", true, "AA", "\u6e05\u9664 AA \u7b5b\u9009", undefined],
  ] as const)(
    "clears the %s country filter by voice and keyboard (embedded=%s, %s) without tuning",
    async (language, embedded, code, name, description) => {
      await setLanguage(language);
      const request = vi.fn<typeof fetch>(
        async () => new Response(null, { status: 404 }),
      );
      setWorldRadioFetchForTest(request);
      const engine = createDelayedSingletonAudioEngine(1);
      setWorldRadioAudioEngineFactoryForTest(() => engine);
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const context = {
        client: runtime.client,
        tenantId: "demo",
        roomId: "room",
        queryClient,
        exitVoiceMode: vi.fn(),
      };
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <WorldRadioPage embedded={embedded} tenantId="demo" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      await waitFor(() =>
        expect(getWorldRadioState().catalogLoaded).toBe(true),
      );
      if (code === "AL") {
        await act(async () => {
          await tuneWorldRadioStation(makeTestStation("sample", "Sample FM"), {
            playStatic: false,
          });
        });
        expect(getWorldRadioState().playbackStatus).toBe("playing");
      }
      const { accountId, currentStation, playbackStatus } =
        getWorldRadioState();
      const initialCalls = structuredClone(engine.calls);
      request.mockClear();
      expect(screen.queryByRole("button", { name })).toBeNull();
      expect(screen.queryByRole("button", { name: code })).toBeNull();
      act(() => setWorldRadioCountryLock(code));
      const locked = readWorldRadioPreferences(accountId);
      expect(locked.countryLock).toBe(code);
      const button = screen.getByRole("button", { name });
      expect(button).toHaveTextContent(code);
      if (description) expect(button).toHaveAccessibleDescription(description);
      else expect(button).not.toHaveAccessibleDescription();
      // Give the bridge a visible target in jsdom, which has no layout.
      vi.spyOn(button, "getBoundingClientRect").mockReturnValue(
        new DOMRect(10, 10, 60, 24),
      );
      expect(button).not.toHaveAttribute("data-voice-risk");
      expect(readPageTargets(context).split("\n")).toContain("e1 " + name);
      await act(async () => {
        const result = await runPageAction(
          { action: "click", target: "e1" },
          context,
        );
        expect(result.status).toBe("done");
      });
      expect(button).not.toBeInTheDocument();
      const cleared = { countryLock: null, currentStation, playbackStatus };
      expect(getWorldRadioState()).toMatchObject(cleared);
      expect(readWorldRadioPreferences(accountId)).toEqual({
        ...locked,
        countryLock: null,
      });

      act(() => setWorldRadioCountryLock(code));
      const focused = screen.getByRole("button", { name });
      const key = embedded ? "Enter" : " ";
      focused.focus();
      expect(focused).toHaveFocus();
      expect(focused).toHaveAttribute("type", "button");
      expect(fireEvent.keyDown(focused, { key })).toBe(true);
      expect(fireEvent.keyUp(focused, { key })).toBe(true);
      // jsdom does not synthesize the native button click after a key press.
      fireEvent.click(focused, { detail: 0 });
      expect(focused).not.toBeInTheDocument();
      expect(getWorldRadioState()).toMatchObject(cleared);
      expect(request).not.toHaveBeenCalled();
      expect(engine.calls).toEqual(initialCalls);
      expect(readWorldRadioPreferences(accountId)).toEqual({
        ...locked,
        countryLock: null,
      });
    },
  );

  it("exposes accessible favorites filter label, empty-favorites notice, and cleans truncated catalog place names (#1477)", async () => {
    expect(
      normalizeWorldRadioPlaceName(
        "The United Kingdom Of Great Britain And No",
        "GB",
      ),
    ).toBe("United Kingdom");
    expect(
      normalizeWorldRadioPlaceName(
        "Ascension And Tristan Da Cunha Saint Helen",
        "SH",
      ),
    ).toBe("Saint Helena");

    initWorldRadioSession({ accountId: "acc-1477", labEnabled: true });
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten-1/radio"]}>
            <WorldRadioPage embedded tenantId="ten-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const favFilter = await screen.findByTestId("world-radio-favorites-filter");
    expect(favFilter).toHaveAccessibleName(
      "Show favorite stations only (0 saved)",
    );
    fireEvent.click(favFilter);
    expect(screen.getByTestId("world-radio-favorites-empty")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Show all stations" }));
    expect(screen.queryByTestId("world-radio-favorites-empty")).toBeNull();
  });

  it("blocks random playback on unmatched AI tune prompts, syncs & clears stuck prompts across Stage and Popover (#1773)", async () => {
    await setLanguage("zh-CN");
    const mockEngine = createDelayedSingletonAudioEngine(10);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
    initWorldRadioSession({ accountId: "acc-1773-ai", labEnabled: true });

    const initialStation = FALLBACK_SEED_STATIONS[0]!;
    await act(async () => {
      await tuneWorldRadioStation(initialStation, { playStatic: false });
    });
    const baselinePlayCalls = mockEngine.calls.playStream.length;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten-1/radio"]}>
            <Routes>
              <Route
                element={
                  <>
                    <WorldRadioPage tenantId="ten-1" />
                    <WorldRadioPopover tenantId="ten-1" />
                  </>
                }
                path="/t/:tenantId/radio"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const stageInput = await screen.findByTestId("world-radio-ai-tuner-input");
    const unmatchedPrompt =
      "\u706b\u661f\u91cf\u5b50\u8d85\u7a7a\u95f4\u7535\u53f0";
    fireEvent.change(stageInput, { target: { value: unmatchedPrompt } });
    await act(async () => {
      fireEvent.submit(stageInput.closest("form")!);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(getWorldRadioState().errorCode).toBe("no_matching_stations");
    });
    // Must keep current station and playback untouched (zero random playStream calls).
    expect(mockEngine.calls.playStream.length).toBe(baselinePlayCalls);
    expect(getWorldRadioState().currentStation?.id).toBe(initialStation.id);
    expect(getWorldRadioState().aiTuneChips).toEqual([]);
    expect(screen.getByText(zhCN.worldRadio.statusNoMatch)).toBeVisible();

    // Clear button must appear on both Stage and Popover even with zero chips.
    expect(screen.getByTestId("world-radio-ai-clear")).toBeVisible();
    act(() => {
      setWorldRadioPopoverOpen(true);
    });
    const popover = await screen.findByTestId("world-radio-popover");
    const popoverInput = within(popover).getByRole("textbox", {
      name: zhCN.worldRadio.aiTuneSubmit,
    });
    expect(popoverInput).toHaveValue(unmatchedPrompt);
    expect(
      within(popover).getByTestId("world-radio-popover-no-match"),
    ).toHaveTextContent(zhCN.worldRadio.statusNoMatch);
    expect(
      within(popover).getByTestId("world-radio-popover-ai-clear"),
    ).toBeVisible();

    // Clicking Clear in Popover clears store state, errorCode, and syncs Stage input back to "".
    fireEvent.click(
      within(popover).getByTestId("world-radio-popover-ai-clear"),
    );
    expect(getWorldRadioState().aiTunePrompt).toBe("");
    expect(getWorldRadioState().errorCode).toBeNull();
    expect(popoverInput).toHaveValue("");
    expect(stageInput).toHaveValue("");

    // Manually deleting input to empty after a no-match prompt must also clear store aiTunePrompt.
    fireEvent.change(stageInput, { target: { value: unmatchedPrompt } });
    await act(async () => {
      fireEvent.submit(stageInput.closest("form")!);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(getWorldRadioState().aiTunePrompt).toBe(unmatchedPrompt);
    });
    fireEvent.change(stageInput, { target: { value: "" } });
    expect(getWorldRadioState().aiTunePrompt).toBe("");
    expect(getWorldRadioState().errorCode).toBeNull();
    expect(popoverInput).toHaveValue("");
  });

  it("cancels in-flight AI tune requests on clear and preserves non-AI playback errors (#1773)", async () => {
    const mockEngine = createDelayedSingletonAudioEngine(10);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);
    initWorldRadioSession({
      accountId: "acc-1773-clear-race",
      labEnabled: true,
    });

    let resolveAiTune!: (res: Response) => void;
    let aborted = false;
    setWorldRadioFetchForTest((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/world-radio/ai-tune")) {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise<Response>((resolve) => {
          resolveAiTune = resolve;
        });
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      worldRadio: {
        getBridge: async () => ({
          baseUrl: "http://127.0.0.1:4199",
          token: "tok",
        }),
      },
    };

    const initialStation = FALLBACK_SEED_STATIONS[0]!;
    await tuneWorldRadioStation(initialStation, { playStatic: false });
    const baselinePlays = mockEngine.calls.playStream.length;

    // 1. Clearing while an AI tune request is in-flight aborts and prevents late station switch.
    const pendingTune = applyWorldRadioAiTunePrompt("Tokyo jazz");
    await waitFor(() => expect(resolveAiTune).toBeDefined());
    clearWorldRadioAiTune();
    expect(aborted).toBe(true);
    expect(getWorldRadioState().aiTuneBusy).toBe(false);
    expect(getWorldRadioState().aiTunePrompt).toBe("");

    resolveAiTune(
      new Response(
        JSON.stringify({ ok: true, filters: { countries: ["FR"] } }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );
    expect(await pendingTune).toBe(false);
    expect(mockEngine.calls.playStream.length).toBe(baselinePlays);
    expect(getWorldRadioState().currentStation?.id).toBe(initialStation.id);
    expect(getWorldRadioState().aiTuneChips).toEqual([]);

    // 2. Clearing an AI draft must preserve playback errors such as all_streams_failed.
    const failingEngine: WorldRadioAudioEngine = {
      ...createDelayedSingletonAudioEngine(10),
      playStream: async () => false,
    };
    setWorldRadioAudioEngineFactoryForTest(() => failingEngine);
    resetWorldRadioForTest();
    initWorldRadioSession({
      accountId: "acc-1773-preserve-err",
      labEnabled: true,
    });
    await tuneWorldRadioStation(initialStation, { playStatic: false });
    expect(getWorldRadioState().errorCode).toBe("all_streams_failed");

    clearWorldRadioAiTune();
    expect(getWorldRadioState().errorCode).toBe("all_streams_failed");
  });

  it("localizes missing-city country fallback labels and deduplicates country metadata across Stage, Popover, and MiniBar (#1773)", async () => {
    expect(
      formatWorldRadioCityLabel({ city: "Japan", countryCode: "JP" }, "zh-CN"),
    ).toBe("\u65e5\u672c");
    expect(
      formatWorldRadioCityLabel({ city: "Chile", countryCode: "CL" }, "zh-CN"),
    ).toBe("\u667a\u5229");
    expect(
      formatWorldRadioCityLabel(
        { city: "United Kingdom", countryCode: "GB" },
        "zh-CN",
      ),
    ).toBe("\u82f1\u56fd");
    expect(
      formatWorldRadioCityLabel(
        { city: "The Netherlands", countryCode: "NL" },
        "zh-CN",
      ),
    ).toBe("\u8377\u5170");
    expect(
      formatWorldRadioCityLabel({ city: "JP", countryCode: "JP" }, "zh-CN"),
    ).toBe("\u65e5\u672c");
    expect(
      formatWorldRadioCityLabel({ city: "", countryCode: "JP" }, "zh-CN"),
    ).toBe("\u65e5\u672c");
    expect(
      formatWorldRadioCityLabel({ city: "Tokyo", countryCode: "JP" }, "zh-CN"),
    ).toBe("Tokyo");

    await setLanguage("zh-CN");
    const mockEngine = createDelayedSingletonAudioEngine(10);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
    initWorldRadioSession({ accountId: "acc-1773-city", labEnabled: true });

    const missingCityStation: WorldRadioStation = {
      ...makeTestStation("st-jp-country", "Antenna Web Tokyo", "JP"),
      city: "Japan",
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten-1/briefing"]}>
            <Routes>
              <Route
                element={
                  <>
                    <WorldRadioPage embedded tenantId="ten-1" />
                    <BotFmMiniBar tenantId="ten-1" />
                  </>
                }
                path="/t/:tenantId/briefing"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const stage = await screen.findByTestId("world-radio-stage");
    await act(async () => {
      await tuneWorldRadioStation(missingCityStation, { playStatic: false });
      setWorldRadioPopoverOpen(true);
    });

    expect(within(stage).getByRole("heading", { level: 1 })).toHaveTextContent(
      "\u65e5\u672c",
    );
    expect(within(stage).queryByText("Japan")).toBeNull();
    // Secondary country metadata must not duplicate localized country label.
    expect(within(stage).getAllByText("\u65e5\u672c")).toHaveLength(1);

    const popover = await screen.findByTestId("world-radio-popover");
    expect(
      within(popover).getByRole("heading", { level: 2 }),
    ).toHaveTextContent("\u65e5\u672c");
    expect(within(popover).queryByText("Japan")).toBeNull();
    expect(within(popover).getAllByText("\u65e5\u672c")).toHaveLength(1);

    const miniBarStation = await screen.findByTestId(
      "world-radio-minibar-station",
    );
    expect(miniBarStation).toHaveTextContent("\u65e5\u672c");
    expect(miniBarStation).not.toHaveTextContent("Japan");
  });

  it("links embedded stage to ?break=5, clamps 5m break countdown to 05:00, isolates Local Ambient controls, and keeps zh-CN free of English leaks (#1773)", async () => {
    // 1. zh-CN localization audit for recallWatchingIdle & syncWorldRadioHint.
    expect(zhCN.worldRadio.recallWatchingIdle).not.toContain("Needs You");
    expect(zhCN.liveAtmosphere.syncWorldRadioHint).not.toContain("World Radio");

    await setLanguage("zh-CN");
    const mockEngine = createDelayedSingletonAudioEngine(10);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
    initWorldRadioSession({ accountId: "acc-1773-break", labEnabled: true });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();

    // 2. Embedded stage openBreakStage link includes ?break=5.
    const embeddedView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten-1/briefing"]}>
            <WorldRadioPage embedded tenantId="ten-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(
      await screen.findByTestId("world-radio-open-fullscreen"),
    ).toHaveAttribute("href", "/t/ten-1/radio?break=5");
    embeddedView.unmount();

    // 3. Break countdown starts cleanly at 05:00 even if store starts slightly after initial render.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T08:00:00.000Z"));
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten-1/radio"]}>
            <Routes>
              <Route
                element={
                  <>
                    <WorldRadioPage tenantId="ten-1" />
                    <WorldRadioPopover tenantId="ten-1" />
                  </>
                }
                path="/t/:tenantId/radio"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    // Advance clock 250ms before triggering break externally so endsAtMs - nowMs > 300_000 without clamp.
    vi.setSystemTime(new Date("2026-12-17T08:00:00.250Z"));
    act(() => {
      startWorldRadioBreak({ durationMinutes: 5 });
    });
    expect(screen.getByText(/05:00/u)).toBeVisible();
    expect(screen.queryByText(/05:01/u)).toBeNull();

    // 4. Local Ambient mode disables 15s translate button even while playing and uses local-ambient aria-labels.
    await act(async () => {
      await setWorldRadioSourceMode("local-ambient");
      setWorldRadioPopoverOpen(true);
    });
    const stagePlayBtn = screen.getByTestId("world-radio-play-toggle");
    expect(stagePlayBtn).toHaveAccessibleName(zhCN.worldRadio.playLocalAmbient);
    const popover = screen.getByTestId("world-radio-popover");
    expect(
      within(popover).getByRole("button", {
        name: zhCN.worldRadio.playLocalAmbient,
      }),
    ).toBeVisible();

    await act(async () => {
      await toggleWorldRadioPlayback();
    });
    expect(getWorldRadioState().sourceMode).toBe("local-ambient");
    expect(getWorldRadioState().playbackStatus).toBe("playing");
    expect(screen.getByTestId("world-radio-translate-15s")).toBeDisabled();
    expect(stagePlayBtn).toHaveAccessibleName(
      zhCN.worldRadio.pauseLocalAmbient,
    );
    expect(
      within(popover).getByRole("button", {
        name: zhCN.worldRadio.pauseLocalAmbient,
      }),
    ).toBeVisible();
  });
});
