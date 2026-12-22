import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  createBotFmAudioEngine,
  DJ_DUCK_FACTOR,
  DJ_RAMP_BACK_SEC,
  EARCON_ATTACK_SEC,
  EARCON_MAX_PEAK_GAIN,
  EARCON_RELEASE_SEC,
  type BotFmAudioEngine,
} from "./audio-engine";
import { BotFmControls } from "./bot-fm-controls";
import { BotFmMiniBar } from "./bot-fm-mini-bar";
import {
  BOT_FM_DJ_COOLDOWN_MS,
  BOT_FM_PREVIEW_SUSPEND_DELAY_MS,
  dispatchBotFmActivityEvent,
  enableBotFm,
  getBotFmState,
  notifyWorldRadioPlaybackActive,
  pauseBotFmForExclusiveAudio,
  previewBotFmEarcon,
  registerBotFmExclusiveAudioListener,
  resetBotFmForTest,
  setBotFmAudioEngineLoaderForTest,
  setBotFmDjMode,
  setBotFmFetchForTest,
} from "./store";

interface RecordedRamp {
  readonly kind: "set" | "linear" | "exp" | "cancel";
  readonly value: number;
  readonly time: number;
}

class MockAudioParam {
  value = 1;
  readonly events: RecordedRamp[] = [];

  setValueAtTime(value: number, time: number) {
    this.value = value;
    this.events.push({ kind: "set", value, time });
    return this;
  }

  linearRampToValueAtTime(value: number, time: number) {
    this.value = value;
    this.events.push({ kind: "linear", value, time });
    return this;
  }

  exponentialRampToValueAtTime(value: number, time: number) {
    this.value = value;
    this.events.push({ kind: "exp", value, time });
    return this;
  }

  cancelScheduledValues(time: number) {
    this.events.push({ kind: "cancel", value: this.value, time });
    return this;
  }
}

class MockGainNode {
  readonly gain = new MockAudioParam();
  readonly connectedTo: unknown[] = [];
  disconnected = false;

  connect(target: unknown) {
    this.connectedTo.push(target);
    return target;
  }

  disconnect() {
    this.disconnected = true;
  }
}

class MockFilterNode {
  type: BiquadFilterType = "lowpass";
  readonly frequency = new MockAudioParam();
  readonly Q = new MockAudioParam();
  disconnected = false;

  connect(target: unknown) {
    return target;
  }

  disconnect() {
    this.disconnected = true;
  }
}

class MockOscillatorNode {
  type: OscillatorType = "sine";
  readonly frequency = new MockAudioParam();
  readonly detune = new MockAudioParam();
  started = false;
  stopped = false;
  disconnected = false;
  onended: (() => void) | null = null;

  connect(target: unknown) {
    return target;
  }

  disconnect() {
    this.disconnected = true;
  }

  start() {
    this.started = true;
  }

  stop() {
    this.stopped = true;
  }
}

class MockBufferSourceNode {
  buffer: AudioBuffer | null = null;
  loop = false;
  started = false;
  stopped = false;
  disconnected = false;
  onended: (() => void) | null = null;

  connect(target: unknown) {
    return target;
  }

  disconnect() {
    this.disconnected = true;
  }

  start() {
    this.started = true;
  }

  stop() {
    this.stopped = true;
  }
}

class MockAudioContext {
  state: AudioContextState = "running";
  currentTime = 10;
  sampleRate = 44_100;
  destination = {};
  readonly gains: MockGainNode[] = [];
  readonly filters: MockFilterNode[] = [];
  readonly oscillators: MockOscillatorNode[] = [];
  readonly bufferSources: MockBufferSourceNode[] = [];
  closed = false;
  suspendCalls = 0;

  createGain() {
    const node = new MockGainNode();
    this.gains.push(node);
    return node as unknown as GainNode;
  }

  createBiquadFilter() {
    const filter = new MockFilterNode();
    this.filters.push(filter);
    return filter as unknown as BiquadFilterNode;
  }

  createOscillator() {
    const osc = new MockOscillatorNode();
    this.oscillators.push(osc);
    return osc as unknown as OscillatorNode;
  }

  createBufferSource() {
    const src = new MockBufferSourceNode();
    this.bufferSources.push(src);
    return src as unknown as AudioBufferSourceNode;
  }

  createBuffer(_channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return {
      duration: length / sampleRate,
      length,
      sampleRate,
      numberOfChannels: 1,
      getChannelData: () => data,
    } as unknown as AudioBuffer;
  }

  async decodeAudioData() {
    return {
      duration: 1.2,
      length: 44_100,
      sampleRate: 44_100,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(100),
    } as unknown as AudioBuffer;
  }

  async resume() {
    if (this.state === "suspended") {
      this.state = "running";
    }
  }

  async suspend() {
    this.suspendCalls += 1;
    if (this.state === "running") {
      this.state = "suspended";
    }
  }

  async close() {
    this.closed = true;
    this.state = "closed";
  }
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

afterEach(() => {
  cleanup();
  resetBotFmForTest();
  resetLanguageForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Bot FM Three-Track Audio Engine & UI", () => {
  it("synthesizes Track 1 ambient bed, caps Track 2 earcons without ducking, ducks Track 1 to 35% during Track 3 with 500ms ramp back, and cleans up on stop", async () => {
    const createdContexts: MockAudioContext[] = [];
    class TrackedAudioContext extends MockAudioContext {
      constructor() {
        super();
        createdContexts.push(this);
      }
    }
    vi.stubGlobal("AudioContext", TrackedAudioContext);

    const engine = createBotFmAudioEngine();
    const status = await engine.start({
      ambientEnabled: true,
      ambientVolume: 0.5,
      muted: false,
    });
    expect(status).toBe("playing");
    expect(createdContexts).toHaveLength(1);
    const ctx = createdContexts[0]!;

    // gains[0]=master, gains[1]=ambientBus, gains[2]=earconBus, gains[3]=voiceDropBus
    const ambientBus = ctx.gains[1]!;
    expect(ctx.bufferSources).toHaveLength(1);
    expect(ctx.bufferSources[0]!.loop).toBe(true);
    expect(ctx.oscillators).toHaveLength(3); // 3 warm pad oscillators

    // Track 2 earcons: all 4 semantic chords synthesize with 80ms attack / 600ms release,
    // peak <= 0.30, and NEVER touch ambientBusGain.
    const ambientEventsBeforeEarcons = ambientBus.gain.events.length;
    for (const kind of ["working", "done", "needs_you", "error"] as const) {
      await engine.playEarcon(kind);
    }
    expect(ambientBus.gain.events.length).toBe(ambientEventsBeforeEarcons);

    // Every earcon envelope gain node has peak <= EARCON_MAX_PEAK_GAIN and 80ms attack / 600ms release.
    const earconEnvelopeNodes = ctx.gains.slice(6);
    expect(earconEnvelopeNodes.length).toBeGreaterThanOrEqual(10);
    for (const env of earconEnvelopeNodes) {
      const linearRamps = env.gain.events.filter((e) => e.kind === "linear");
      const expRamps = env.gain.events.filter((e) => e.kind === "exp");
      const sets = env.gain.events.filter((e) => e.kind === "set");
      expect(linearRamps).toHaveLength(1);
      expect(expRamps).toHaveLength(1);
      expect(linearRamps[0]!.value).toBeLessThanOrEqual(EARCON_MAX_PEAK_GAIN);
      expect(linearRamps[0]!.time - sets[0]!.time).toBeCloseTo(
        EARCON_ATTACK_SEC,
        3,
      );
      expect(expRamps[0]!.time - sets[1]!.time).toBeCloseTo(
        EARCON_RELEASE_SEC,
        3,
      );
    }

    // Track 3 DJ drop ducks Track 1 to 35% and ramps back to 100% over 500ms on end.
    const dropPromise = engine.playVoiceDrop(btoa("RIFF0000WAVE"));
    await waitFor(() => {
      expect(ctx.bufferSources).toHaveLength(2);
    });
    const duckRamp = ambientBus.gain.events
      .filter((e) => e.kind === "linear")
      .at(-1);
    expect(duckRamp?.value).toBeCloseTo(0.5 * DJ_DUCK_FACTOR, 3);

    // Finish voice drop playback and assert 500ms ramp back to baseline 0.5.
    ctx.currentTime = 12;
    ctx.bufferSources[1]!.onended?.();
    await expect(dropPromise).resolves.toBe(true);

    const restoreRamp = ambientBus.gain.events
      .filter((e) => e.kind === "linear")
      .at(-1);
    expect(restoreRamp?.value).toBeCloseTo(0.5, 3);
    expect(restoreRamp!.time - 12).toBeCloseTo(DJ_RAMP_BACK_SEC, 3);

    // Stop cleanly tears down every oscillator, buffer source, and closes AudioContext.
    engine.stop();
    expect(ctx.closed).toBe(true);
    for (const src of ctx.bufferSources) {
      expect(src.disconnected).toBe(true);
    }
    for (const osc of ctx.oscillators) {
      expect(osc.stopped).toBe(true);
      expect(osc.disconnected).toBe(true);
    }
  });

  it("links a paused radio session back to the stage even from Briefing", () => {
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
    notifyWorldRadioPlaybackActive(false, { hasSession: true });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={["/t/tenant-a/briefing"]}>
          <BotFmMiniBar tenantId="tenant-a" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("link", { name: "Open full view" }),
    ).toHaveAttribute("href", "/t/tenant-a/radio");
    expect(
      screen.getByRole("button", { name: "Play World Radio" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Hide World Radio bar" }),
    ).toBeVisible();
  });

  it("hides the mini bar by default when idle, strictly lazy-loads audio on Play, persists across Room switches, deep-links to ?tab=bot-fm, and hides Open full view on /briefing", async () => {
    let audioStatus: "playing" | "suspended" = "suspended";
    const mockEngine: BotFmAudioEngine = {
      start: vi.fn(async () => audioStatus),
      resume: vi.fn(async () => {
        audioStatus = "playing";
        return audioStatus;
      }),
      updateConfig: vi.fn(),
      playEarcon: vi.fn(async () => audioStatus),
      playVoiceDrop: vi.fn(async () => true),
      stop: vi.fn(),
      getStatus: () => audioStatus,
    };
    const loader = vi.fn(async () => ({
      createBotFmAudioEngine: () => mockEngine,
    }));
    setBotFmAudioEngineLoaderForTest(loader);

    function RoomSwitcher() {
      const navigate = useNavigate();
      return (
        <div>
          <button
            onClick={() => void navigate("/t/tenant-a/rooms/room-2/chat")}
            type="button"
          >
            Switch to Room 2
          </button>
          <button
            onClick={() => void navigate("/t/tenant-a/briefing?tab=bot-fm")}
            type="button"
          >
            Go to Briefing
          </button>
          <Routes>
            <Route
              element={
                <div>
                  <p>Room 1 view</p>
                  <BotFmControls />
                </div>
              }
              path="/t/:tenantId/rooms/room-1/chat"
            />
            <Route
              element={<p>Room 2 view</p>}
              path="/t/:tenantId/rooms/room-2/chat"
            />
            <Route
              element={<p>Briefing view</p>}
              path="/t/:tenantId/briefing"
            />
          </Routes>
          <BotFmMiniBar tenantId="tenant-a" />
        </div>
      );
    }

    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-1/chat"]}>
          <RoomSwitcher />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Before ever activating Bot FM, the mini bar stays hidden and audio engine is never loaded.
    expect(loader).not.toHaveBeenCalled();
    expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();

    // Activating Bot FM dynamically imports the audio engine and surfaces the mini bar + suspended prompt.
    fireEvent.click(screen.getByRole("button", { name: "Start Bot FM" }));
    expect(await screen.findByTestId("bot-fm-mini-bar")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Open full view" }),
    ).toHaveAttribute("href", "/t/tenant-a/briefing?tab=bot-fm");
    const tapButtons = await screen.findAllByRole("button", {
      name: "Tap to enable companion audio",
    });
    expect(tapButtons.length).toBeGreaterThanOrEqual(1);
    expect(loader).toHaveBeenCalledTimes(1);

    // Tapping the inline prompt resumes audio.
    fireEvent.click(tapButtons[0]!);
    await waitFor(() => {
      expect(getBotFmState().audioStatus).toBe("playing");
    });

    // Navigating to Room 2 keeps Bot FM running without restarting or stopping the engine.
    fireEvent.click(screen.getByRole("button", { name: "Switch to Room 2" }));
    expect(await screen.findByText("Room 2 view")).toBeVisible();
    expect(getBotFmState().enabled).toBe(true);
    expect(getBotFmState().audioStatus).toBe("playing");
    expect(mockEngine.stop).not.toHaveBeenCalled();

    // Navigating onto /t/:tenantId/briefing hides the redundant "Open full view" link.
    fireEvent.click(screen.getByRole("button", { name: "Go to Briefing" }));
    expect(await screen.findByText("Briefing view")).toBeVisible();
    expect(screen.getByTestId("bot-fm-mini-bar")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Open full view" })).toBeNull();

    // Mute and pause controls update state cleanly; paused active session stays resumable until dismissed.
    const miniBar = screen.getByTestId("bot-fm-mini-bar");
    expect(miniBar).toHaveClass("min-h-11");

    const pauseButton = screen.getByRole("button", { name: "Pause Bot FM" });
    const muteButton = screen.getByRole("button", { name: "Mute Bot FM" });
    expect(pauseButton).toHaveClass("size-9");
    expect(muteButton).toHaveClass("size-9");

    fireEvent.click(muteButton);
    expect(getBotFmState().muted).toBe(true);
    expect(getBotFmState().audioStatus).toBe("muted");

    fireEvent.click(pauseButton);
    expect(getBotFmState().enabled).toBe(false);
    expect(getBotFmState().hasActiveSession).toBe(true);
    expect(mockEngine.stop).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("bot-fm-mini-bar")).toBeVisible();

    // Dismissing the paused bar hides it cleanly.
    const hideButton = screen.getByRole("button", { name: "Hide Bot FM bar" });
    expect(hideButton).toHaveClass("size-9");
    fireEvent.click(hideButton);
    expect(screen.queryByTestId("bot-fm-mini-bar")).toBeNull();
  });

  it("pauses Bot FM cleanly for exclusive foreground audio without surfacing the bar when idle, and notifies listeners on resume", async () => {
    const mockEngine: BotFmAudioEngine = {
      start: vi.fn(async () => "playing" as const),
      resume: vi.fn(async () => "playing" as const),
      updateConfig: vi.fn(),
      playEarcon: vi.fn(async () => "playing" as const),
      playVoiceDrop: vi.fn(async () => true),
      stop: vi.fn(),
      getStatus: () => "playing",
    };
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => mockEngine,
    }));

    // Pausing when never enabled is a no-op and keeps the mini bar hidden.
    expect(pauseBotFmForExclusiveAudio()).toBe(false);
    expect(getBotFmState().hasActiveSession).toBe(false);

    const onBotFmResumed = vi.fn();
    const unregister = registerBotFmExclusiveAudioListener(onBotFmResumed);

    await enableBotFm();
    expect(onBotFmResumed).toHaveBeenCalledTimes(1);
    expect(getBotFmState().enabled).toBe(true);

    // Exclusive audio (e.g. Commute Briefing or PTT mic) stops the engine immediately.
    expect(pauseBotFmForExclusiveAudio()).toBe(true);
    expect(getBotFmState().enabled).toBe(false);
    expect(getBotFmState().audioStatus).toBe("off");
    expect(getBotFmState().pausedForExclusiveAudio).toBe(true);
    expect(getBotFmState().hasActiveSession).toBe(true);
    expect(mockEngine.stop).toHaveBeenCalledTimes(1);

    // Explicitly re-enabling Bot FM notifies exclusive-audio subscribers again.
    await enableBotFm();
    expect(onBotFmResumed).toHaveBeenCalledTimes(2);
    expect(getBotFmState().pausedForExclusiveAudio).toBe(false);

    unregister();
  });

  it("enforces the 90s DJ drop cooldown while letting Needs You bypass it, and supports all 4 earcon previews in BotFmControls", async () => {
    const playEarcon = vi.fn(async () => "playing" as const);
    const playVoiceDrop = vi.fn(async () => true);
    const mockEngine: BotFmAudioEngine = {
      start: vi.fn(async () => "playing" as const),
      resume: vi.fn(async () => "playing" as const),
      updateConfig: vi.fn(),
      playEarcon,
      playVoiceDrop,
      stop: vi.fn(),
      getStatus: () => "playing",
    };
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => mockEngine,
    }));

    const djFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        text: "Build finished quietly.",
        audio_base64: btoa("RIFF0000WAVE"),
        content_type: "audio/wav",
      }),
    );
    setBotFmFetchForTest(djFetch);

    await enableBotFm();
    setBotFmDjMode("milestones_only");

    const baseTime = 1_700_000_000_000;
    // First milestone speaks.
    await dispatchBotFmActivityEvent({
      kind: "milestone",
      summary: "PR merged cleanly",
      nowMs: baseTime,
    });
    expect(djFetch).toHaveBeenCalledTimes(1);
    expect(playVoiceDrop).toHaveBeenCalledTimes(1);

    // Second milestone within 90s is suppressed by cooldown (earcon still plays).
    await dispatchBotFmActivityEvent({
      kind: "milestone",
      summary: "Tests passed",
      nowMs: baseTime + 30_000,
    });
    expect(djFetch).toHaveBeenCalledTimes(1);
    expect(playEarcon).toHaveBeenCalledTimes(2);

    // Needs You bypasses the 90s cooldown guard.
    await dispatchBotFmActivityEvent({
      kind: "needs_you",
      summary: "Approval waiting",
      nowMs: baseTime + 35_000,
    });
    expect(djFetch).toHaveBeenCalledTimes(2);
    expect(playVoiceDrop).toHaveBeenCalledTimes(2);

    // After 90s cooldown elapses, milestone speaks again.
    await dispatchBotFmActivityEvent({
      kind: "milestone",
      summary: "Release verified",
      nowMs: baseTime + 35_000 + BOT_FM_DJ_COOLDOWN_MS + 1_000,
    });
    expect(djFetch).toHaveBeenCalledTimes(3);

    // Render controls panel and test all 4 earcon preview buttons + DJ mode toggle.
    render(<BotFmControls />);
    for (const label of ["Working", "Done", "Needs You", "Error"]) {
      fireEvent.click(
        screen.getByRole("button", { name: `Preview ${label} earcon` }),
      );
    }
    await waitFor(() => {
      expect(playEarcon).toHaveBeenCalledWith("working");
      expect(playEarcon).toHaveBeenCalledWith("done");
      expect(playEarcon).toHaveBeenCalledWith("needs_you");
      expect(playEarcon).toHaveBeenCalledWith("error");
    });

    fireEvent.click(screen.getByRole("tab", { name: "All key events" }));
    expect(getBotFmState().djMode).toBe("all_key_events");
  });

  it("bridges Needs You transitions into Bot FM only when enabled and never subscribes while off", async () => {
    const playEarcon = vi.fn(async () => "playing" as const);
    const playVoiceDrop = vi.fn(async () => true);
    const mockEngine: BotFmAudioEngine = {
      start: vi.fn(async () => "playing" as const),
      resume: vi.fn(async () => "playing" as const),
      updateConfig: vi.fn(),
      playEarcon,
      playVoiceDrop,
      stop: vi.fn(),
      getStatus: () => "playing",
    };
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => mockEngine,
    }));
    setBotFmFetchForTest(
      vi.fn<typeof fetch>(async () =>
        Response.json({
          text: "One approval is waiting for you.",
          audio_base64: btoa("RIFF0000WAVE"),
          content_type: "audio/wav",
        }),
      ),
    );

    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
    const qc = createQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <BotFmMiniBar needsYouCount={0} tenantId="tenant-a" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // While off, Needs You increase fires nothing.
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <BotFmMiniBar needsYouCount={1} tenantId="tenant-a" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(playEarcon).not.toHaveBeenCalled();

    // Enable Bot FM, then raise Needs You count -> fires needs_you earcon + DJ drop.
    await enableBotFm();
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <BotFmMiniBar needsYouCount={1} tenantId="tenant-a" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <BotFmMiniBar needsYouCount={2} tenantId="tenant-a" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(playEarcon).toHaveBeenCalledWith("needs_you");
      expect(playVoiceDrop).toHaveBeenCalledTimes(1);
    });
  });

  it("settles playVoiceDrop on stop, prevents overlapping drops from prematurely unducking Track 1, and disconnects earcon filter nodes", async () => {
    vi.useFakeTimers();
    try {
      const createdContexts: MockAudioContext[] = [];
      class TrackedAudioContext extends MockAudioContext {
        constructor() {
          super();
          createdContexts.push(this);
        }
      }
      vi.stubGlobal("AudioContext", TrackedAudioContext);

      const engine = createBotFmAudioEngine();
      await engine.start({
        ambientEnabled: true,
        ambientVolume: 0.6,
        muted: false,
      });
      const ctx = createdContexts[0]!;
      const ambientBus = ctx.gains[1]!;

      // Earcon filter nodes are explicitly disconnected on oscillator end.
      await engine.playEarcon("needs_you");
      expect(ctx.filters.length).toBeGreaterThanOrEqual(3); // 2 ambient + earcon filters
      const earconFilters = ctx.filters.slice(2);
      for (const osc of ctx.oscillators.slice(3)) {
        osc.onended?.();
      }
      for (const filter of earconFilters) {
        expect(filter.disconnected).toBe(true);
      }

      // Preempting drop #1 with drop #2 settles drop #1 cleanly without unducking drop #2.
      const drop1 = engine.playVoiceDrop(btoa("RIFF0001WAVE"));
      await vi.waitFor(() => {
        expect(ctx.bufferSources).toHaveLength(2);
      });
      const drop1Source = ctx.bufferSources[1]!;

      const drop2 = engine.playVoiceDrop(btoa("RIFF0002WAVE"));
      await expect(drop1).resolves.toBe(false);
      expect(drop1Source.stopped).toBe(true);
      expect(drop1Source.disconnected).toBe(true);

      await vi.waitFor(() => {
        expect(ctx.bufferSources).toHaveLength(3);
      });
      const drop2Source = ctx.bufferSources[2]!;
      const linearAfterDrop2Start = ambientBus.gain.events
        .filter((e) => e.kind === "linear")
        .at(-1);
      expect(linearAfterDrop2Start?.value).toBeCloseTo(0.6 * DJ_DUCK_FACTOR, 3);

      // Advancing past drop #1's original fallback must NOT unduck while drop #2 is active
      // (only drop #2's own completion or stop() should restore Track 1).
      await vi.advanceTimersByTimeAsync(1_000);
      expect(
        ambientBus.gain.events.filter((e) => e.kind === "linear").at(-1)?.value,
      ).toBeCloseTo(0.6 * DJ_DUCK_FACTOR, 3);

      // Calling stop() mid-drop #2 resolves the Promise immediately with false (no hang).
      engine.stop();
      await expect(drop2).resolves.toBe(false);
      expect(drop2Source.stopped).toBe(true);
      expect(drop2Source.disconnected).toBe(true);
      expect(ctx.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-suspends AudioContext after closed-state earcon preview, recovers from chunk-load errors, and resets session on unmount or tenant change", async () => {
    vi.useFakeTimers();
    try {
      let loadAttempts = 0;
      const suspend = vi.fn(async () => undefined);
      const stop = vi.fn();
      const mockEngine: BotFmAudioEngine = {
        start: vi.fn(async () => "playing" as const),
        resume: vi.fn(async () => "playing" as const),
        suspend,
        updateConfig: vi.fn(),
        playEarcon: vi.fn(async () => "playing" as const),
        playVoiceDrop: vi.fn(async () => true),
        stop,
        getStatus: () => "playing",
      };
      setBotFmAudioEngineLoaderForTest(async () => {
        loadAttempts += 1;
        if (loadAttempts === 1) {
          throw new Error("Transient chunk failure");
        }
        return { createBotFmAudioEngine: () => mockEngine };
      });

      // First enable fails cleanly and clears the cached rejected promise.
      const firstStatus = await enableBotFm();
      expect(firstStatus).toBe("off");
      expect(getBotFmState().enabled).toBe(false);

      // Next preview retries the loader and succeeds, then auto-suspends once preview completes.
      const previewStatus = await previewBotFmEarcon("done");
      expect(previewStatus).toBe("playing");
      expect(loadAttempts).toBe(2);
      expect(suspend).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(BOT_FM_PREVIEW_SUSPEND_DELAY_MS + 50);
      expect(suspend).toHaveBeenCalledTimes(1);

      // Switching tenants or unmounting BotFmMiniBar stops active audio and clears session state.
      setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
      const qc = createQueryClient();
      const { rerender, unmount } = render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <BotFmMiniBar needsYouCount={0} tenantId="tenant-a" />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      await enableBotFm();
      await dispatchBotFmActivityEvent({
        kind: "working",
        summary: "Tenant A task",
        nowMs: 1_700_000_000_000,
      });
      expect(getBotFmState().enabled).toBe(true);
      expect(getBotFmState().lastEvent?.label).toBe("Tenant A task");

      rerender(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <BotFmMiniBar needsYouCount={0} tenantId="tenant-b" />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      expect(getBotFmState().enabled).toBe(false);
      expect(getBotFmState().lastEvent).toBeNull();
      expect(stop).toHaveBeenCalled();

      await enableBotFm();
      const stopCallsBeforeUnmount = stop.mock.calls.length;
      unmount();
      expect(getBotFmState().enabled).toBe(false);
      expect(getBotFmState().hasActiveSession).toBe(false);
      expect(stop.mock.calls.length).toBeGreaterThan(stopCallsBeforeUnmount);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows Enabled instead of On air on track toggles whenever Bot FM is off, muted, or suspended (#603)", async () => {
    let engineStatus: "playing" | "suspended" = "suspended";
    const mockEngine: BotFmAudioEngine = {
      start: vi.fn(async () => engineStatus),
      resume: vi.fn(async () => {
        engineStatus = "playing";
        return engineStatus;
      }),
      updateConfig: vi.fn(),
      playEarcon: vi.fn(async () => engineStatus),
      playVoiceDrop: vi.fn(async () => true),
      stop: vi.fn(),
      getStatus: () => engineStatus,
    };
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => mockEngine,
    }));

    const { rerender } = render(<BotFmControls />);

    const track1 = () => screen.getByRole("button", { name: "Ambient bed" });
    const track2 = () => screen.getByRole("button", { name: "Status earcons" });

    // Master switch OFF: enabled sub-tracks must say "Enabled", never "On air", without solid highlight.
    expect(track1()).toHaveTextContent("Enabled");
    expect(track1()).not.toHaveTextContent("On air");
    expect(track1()).toHaveAttribute("aria-pressed", "true");
    expect(track1()).not.toHaveClass("bg-app-action");

    expect(track2()).toHaveTextContent("Enabled");
    expect(track2()).not.toHaveTextContent("On air");
    expect(track2()).toHaveAttribute("aria-pressed", "true");
    expect(track2()).not.toHaveClass("bg-app-action");

    // In zh-CN while OFF: shows localized "Enabled", never localized "On air".
    await setLanguage("zh-CN");
    rerender(<BotFmControls />);
    const zhTrack1 = screen.getByRole("button", {
      name: zhCN.botFm.track1ToggleLabel,
    });
    const zhTrack2 = screen.getByRole("button", {
      name: zhCN.botFm.track2ToggleLabel,
    });
    expect(zhTrack1).toHaveTextContent(zhCN.agentMcpServers.enabled);
    expect(zhTrack1).not.toHaveTextContent(zhCN.botFm.statusOnAir);
    expect(zhTrack2).toHaveTextContent(zhCN.agentMcpServers.enabled);
    expect(zhTrack2).not.toHaveTextContent(zhCN.botFm.statusOnAir);

    // Back to English: suspended state still shows "Enabled", not "On air".
    await setLanguage("en");
    rerender(<BotFmControls />);
    fireEvent.click(screen.getByRole("button", { name: "Start Bot FM" }));
    await waitFor(() => {
      expect(getBotFmState().audioStatus).toBe("suspended");
    });
    expect(track1()).toHaveTextContent("Enabled");
    expect(track2()).toHaveTextContent("Enabled");

    // Once actually playing, enabled tracks show "On air" with solid highlight.
    fireEvent.click(
      screen.getByRole("button", { name: "Tap to enable companion audio" }),
    );
    await waitFor(() => {
      expect(getBotFmState().audioStatus).toBe("playing");
    });
    expect(track1()).toHaveTextContent("On air");
    expect(track1()).toHaveClass("bg-app-action");
    expect(track2()).toHaveTextContent("On air");
    expect(track2()).toHaveClass("bg-app-action");

    // Muting drops track labels back to "Enabled".
    fireEvent.click(screen.getByRole("button", { name: "Mute Bot FM" }));
    expect(getBotFmState().audioStatus).toBe("muted");
    expect(track1()).toHaveTextContent("Enabled");
    expect(track2()).toHaveTextContent("Enabled");

    // Turning Track 1 off displays "Off".
    fireEvent.click(track1());
    expect(track1()).toHaveTextContent("Off");
    expect(track1()).toHaveAttribute("aria-pressed", "false");
  });

  it("isolates Bot FM engine ownership across superseded resume() and cancels pending disabled-state preview on exclusive audio focus yield", async () => {
    const createdContexts: Array<{
      ctx: MockAudioContext;
      resolveResume?: () => void;
    }> = [];

    class DeferredResumeAudioContext extends MockAudioContext {
      override state: AudioContextState = "suspended";
      private readonly entry: {
        ctx: MockAudioContext;
        resolveResume?: () => void;
      };

      constructor() {
        super();
        this.entry = { ctx: this };
        createdContexts.push(this.entry);
      }

      override resume() {
        return new Promise<void>((resolve) => {
          this.entry.resolveResume = () => {
            if (!this.closed) {
              this.state = "running";
            }
            resolve();
          };
        });
      }
    }

    vi.stubGlobal("AudioContext", DeferredResumeAudioContext);
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine,
    }));

    // 1. Old enableBotFm() awaits AudioContext.resume() -> exclusive audio pauses it ->
    //    new enableBotFm() starts fresh running context -> old resume() settles late.
    //    Old task must NOT stop or close the new session's AudioContext.
    const firstEnable = enableBotFm();
    await waitFor(() =>
      expect(createdContexts[0]?.resolveResume).toBeDefined(),
    );

    pauseBotFmForExclusiveAudio();
    expect(createdContexts[0]!.ctx.closed).toBe(true);

    const secondEnable = enableBotFm();
    await waitFor(() =>
      expect(createdContexts[1]?.resolveResume).toBeDefined(),
    );
    createdContexts[1]!.resolveResume!();
    await expect(secondEnable).resolves.toBe("playing");
    expect(createdContexts[1]!.ctx.closed).toBe(false);
    expect(getBotFmState()).toMatchObject({
      audioStatus: "playing",
      enabled: true,
    });

    // Release the stale first resume() — must leave session #2 alive and running.
    createdContexts[0]!.resolveResume!();
    await expect(firstEnable).resolves.toBe("off");
    expect(createdContexts[1]!.ctx.closed).toBe(false);
    expect(createdContexts[1]!.ctx.state).toBe("running");
    expect(getBotFmState()).toMatchObject({
      audioStatus: "playing",
      enabled: true,
    });

    // 2. Disabled-state preview awaiting AudioContext.resume() must yield when
    //    exclusive audio claims focus and schedule 0 oscillators after resume resolves.
    resetBotFmForTest();
    createdContexts.length = 0;
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine,
    }));
    expect(getBotFmState().enabled).toBe(false);

    const previewPromise = previewBotFmEarcon("done");
    await waitFor(() =>
      expect(createdContexts[0]?.resolveResume).toBeDefined(),
    );

    // Exclusive audio focus claimed while preview is suspended in resume().
    pauseBotFmForExclusiveAudio();
    expect(createdContexts[0]!.ctx.closed).toBe(true);

    // Late resume() settles — engine must NOT schedule any preview oscillators.
    createdContexts[0]!.resolveResume!();
    await expect(previewPromise).resolves.toBe("off");
    expect(createdContexts[0]!.ctx.oscillators).toHaveLength(0);
  });
});
