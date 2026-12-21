// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  playWhipCrackSound,
  resetWhipSoundStateForTest,
} from "./studio-whip-sound";

interface FakeBufferSource {
  buffer: AudioBuffer | null;
  connect: ReturnType<typeof vi.fn>;
  onended: (() => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

describe("studio-whip-sound AudioContext auto-suspend (C-30)", () => {
  const originalAudioContext = window.AudioContext;
  let sources: FakeBufferSource[];
  let ctxState: AudioContextState;
  let suspendSpy: ReturnType<typeof vi.fn>;
  let resumeSpy: ReturnType<typeof vi.fn>;
  let ctorCount: number;

  beforeEach(() => {
    vi.useFakeTimers();
    resetWhipSoundStateForTest();
    sources = [];
    ctxState = "running";
    ctorCount = 0;
    suspendSpy = vi.fn(async () => {
      ctxState = "suspended";
    });
    resumeSpy = vi.fn(async () => {
      ctxState = "running";
    });

    class FakeAudioContext {
      currentTime = 0;
      destination = {};
      sampleRate = 48_000;

      constructor() {
        ctorCount += 1;
      }

      get state(): AudioContextState {
        return ctxState;
      }

      createBuffer(_channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          getChannelData: () => data,
          length,
          sampleRate,
        } as unknown as AudioBuffer;
      }

      createBufferSource() {
        const src: FakeBufferSource = {
          buffer: null,
          connect: vi.fn(),
          onended: null,
          start: vi.fn(),
          stop: vi.fn(),
        };
        sources.push(src);
        return src as unknown as AudioBufferSourceNode;
      }

      createBiquadFilter() {
        return {
          Q: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          frequency: {
            exponentialRampToValueAtTime: vi.fn(),
            setValueAtTime: vi.fn(),
          },
          type: "bandpass",
        } as unknown as BiquadFilterNode;
      }

      createGain() {
        return {
          connect: vi.fn(),
          gain: {
            exponentialRampToValueAtTime: vi.fn(),
            setValueAtTime: vi.fn(),
          },
        } as unknown as GainNode;
      }

      createOscillator() {
        return {
          connect: vi.fn(),
          frequency: {
            exponentialRampToValueAtTime: vi.fn(),
            setValueAtTime: vi.fn(),
          },
          start: vi.fn(),
          stop: vi.fn(),
          type: "triangle",
        } as unknown as OscillatorNode;
      }

      resume = resumeSpy;
      suspend = suspendSpy;
    }

    (window as unknown as { AudioContext: unknown }).AudioContext =
      FakeAudioContext;
  });

  afterEach(() => {
    resetWhipSoundStateForTest();
    (window as unknown as { AudioContext: unknown }).AudioContext =
      originalAudioContext;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("suspends the singleton AudioContext 3s after playback onended, cancels on re-trigger, and resumes on next play", async () => {
    playWhipCrackSound(1);
    expect(ctorCount).toBe(1);
    expect(suspendSpy).not.toHaveBeenCalled();

    const firstSnap = sources.find((src) => src.onended !== null);
    expect(firstSnap).toBeDefined();

    // Playback completes -> 3s idle timer begins.
    firstSnap!.onended?.();
    vi.advanceTimersByTime(1_500);
    expect(suspendSpy).not.toHaveBeenCalled();

    // Re-trigger during the idle window cancels the pending suspend timer.
    playWhipCrackSound(2);
    expect(ctorCount).toBe(1);
    vi.advanceTimersByTime(2_000);
    expect(suspendSpy).not.toHaveBeenCalled();

    const secondSnap = [...sources]
      .reverse()
      .find((src) => src.onended !== null);
    expect(secondSnap).toBeDefined();
    secondSnap!.onended?.();

    vi.advanceTimersByTime(2_999);
    expect(suspendSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(suspendSpy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(ctxState).toBe("suspended");

    // Next playback resumes the suspended singleton seamlessly.
    playWhipCrackSound(1);
    expect(ctorCount).toBe(1);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
  });
});
