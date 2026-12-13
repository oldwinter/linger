import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetBotFmForTest } from "@/features/bot-fm/store";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setWorldRadioFetchForTest } from "@/features/teamhub/world-radio-client";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { buildAiTuneChips } from "./ai-tuner";
import {
  FALLBACK_SEED_STATIONS,
  resetWorldRadioCatalogCacheForTest,
} from "./catalog";
import {
  getWorldRadioState,
  initWorldRadioSession,
  resetWorldRadioForTest,
  setWorldRadioAudioEngineFactoryForTest,
  setWorldRadioCountryLock,
  tuneWorldRadioStation,
} from "./store";
import type { WorldRadioStation } from "./types";
import {
  createWorldRadioAudioEngine,
  type WorldRadioAudioEngine,
  type WorldRadioAudioEngineStatus,
} from "./world-radio-audio-engine";
import { WorldRadioGlobe } from "./world-radio-globe";
import { WorldRadioPage } from "./world-radio-page";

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
    resetLanguageForTest();
    resetWorldRadioForTest();
    resetBotFmForTest();
    setWorldRadioAudioEngineFactoryForTest(null);
    setWorldRadioFetchForTest(null);
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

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
});
