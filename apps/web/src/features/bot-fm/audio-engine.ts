export type BotFmEarconKind = "working" | "done" | "needs_you" | "error";

export type BotFmEngineStatus = "off" | "playing" | "suspended" | "unsupported";

export interface BotFmEngineConfig {
  readonly ambientEnabled: boolean;
  readonly ambientVolume: number;
  readonly muted: boolean;
}

export interface BotFmAudioEngine {
  start(config: BotFmEngineConfig): Promise<BotFmEngineStatus>;
  resume(): Promise<BotFmEngineStatus>;
  suspend?(): Promise<void>;
  updateConfig(config: BotFmEngineConfig): void;
  playEarcon(kind: BotFmEarconKind): Promise<BotFmEngineStatus>;
  playVoiceDrop(audioBase64: string): Promise<boolean>;
  stop(): void;
  getStatus(): BotFmEngineStatus;
}

/**
 * Track 2 earcons are strictly capped at 0.25-0.30 relative to Track 1 and
 * never duck Track 1.
 */
export const EARCON_RELATIVE_PEAK_RATIO = 0.28;
export const EARCON_MAX_PEAK_GAIN = 0.3;
export const EARCON_ATTACK_SEC = 0.08;
export const EARCON_RELEASE_SEC = 0.6;

/** Track 3 voice drops duck Track 1 to 35% and ramp back to 100% over 500ms. */
export const DJ_DUCK_FACTOR = 0.35;
export const DJ_DUCK_DOWN_SEC = 0.12;
export const DJ_RAMP_BACK_SEC = 0.5;

const AMBIENT_NOISE_GAIN = 0.22;
const AMBIENT_PAD_GAIN = 0.065;
const VOICE_DROP_GAIN = 0.85;
const PINK_NOISE_DURATION_SEC = 4;

interface EarconNote {
  readonly frequencyHz: number;
  readonly delaySec: number;
  readonly sustainSec: number;
  readonly waveform: OscillatorType;
  readonly filterHz?: number;
  readonly gainScale?: number;
}

const EARCON_PATTERNS: Readonly<
  Record<BotFmEarconKind, readonly EarconNote[]>
> = {
  // Light ascending Maj7 arpeggio (~1.3s total).
  working: [
    { frequencyHz: 523.25, delaySec: 0, sustainSec: 0.05, waveform: "sine" },
    {
      frequencyHz: 659.25,
      delaySec: 0.16,
      sustainSec: 0.05,
      waveform: "sine",
    },
    {
      frequencyHz: 783.99,
      delaySec: 0.32,
      sustainSec: 0.06,
      waveform: "sine",
    },
    {
      frequencyHz: 987.77,
      delaySec: 0.48,
      sustainSec: 0.1,
      waveform: "sine",
      gainScale: 0.85,
    },
  ],
  // Warm major triad resolution (~1.55s total).
  done: [
    {
      frequencyHz: 349.23,
      delaySec: 0,
      sustainSec: 0.12,
      waveform: "sine",
      gainScale: 0.85,
    },
    {
      frequencyHz: 440,
      delaySec: 0.04,
      sustainSec: 0.12,
      waveform: "triangle",
      filterHz: 1100,
      gainScale: 0.7,
    },
    {
      frequencyHz: 523.25,
      delaySec: 0.36,
      sustainSec: 0.28,
      waveform: "sine",
    },
    {
      frequencyHz: 659.25,
      delaySec: 0.42,
      sustainSec: 0.26,
      waveform: "sine",
      gainScale: 0.9,
    },
    {
      frequencyHz: 783.99,
      delaySec: 0.48,
      sustainSec: 0.26,
      waveform: "triangle",
      filterHz: 1400,
      gainScale: 0.65,
    },
  ],
  // Gentle two-note wooden marimba knock (~1.3s total).
  needs_you: [
    {
      frequencyHz: 587.33,
      delaySec: 0,
      sustainSec: 0.06,
      waveform: "triangle",
      filterHz: 900,
    },
    {
      frequencyHz: 440,
      delaySec: 0.28,
      sustainSec: 0.08,
      waveform: "triangle",
      filterHz: 850,
      gainScale: 0.92,
    },
  ],
  // Soft muted low descending interval (~1.35s total).
  error: [
    {
      frequencyHz: 329.63,
      delaySec: 0,
      sustainSec: 0.1,
      waveform: "sine",
      filterHz: 480,
    },
    {
      frequencyHz: 246.94,
      delaySec: 0.3,
      sustainSec: 0.14,
      waveform: "sine",
      filterHz: 420,
      gainScale: 0.9,
    },
  ],
};

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0.35;
  return Math.max(0, Math.min(1, value));
}

function getAudioContextConstructor(): typeof AudioContext | undefined {
  if (typeof globalThis === "undefined") return undefined;
  const scoped = globalThis as typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };
  return scoped.AudioContext ?? scoped.webkitAudioContext;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const clean = base64.includes(",")
    ? base64.slice(base64.indexOf(",") + 1)
    : base64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

/**
 * Generates a warm Paul Kellet pink-noise buffer with smooth loop crossfade so
 * Track 1 plays continuously with zero external audio assets.
 */
function createPinkNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44_100;
  const length = Math.max(
    1024,
    Math.floor(sampleRate * PINK_NOISE_DURATION_SEC),
  );
  const buffer = ctx.createBuffer(1, length, sampleRate);
  const output = buffer.getChannelData(0);

  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < length; i += 1) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    const sample = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.05;
    b6 = white * 0.115926;
    output[i] = Math.max(-0.5, Math.min(0.5, sample));
  }

  // Crossfade loop ends smoothly so repeating the buffer never clicks.
  const fadeSamples = Math.min(2048, Math.floor(length / 8));
  for (let i = 0; i < fadeSamples; i += 1) {
    const ratio = i / fadeSamples;
    const tailIndex = length - fadeSamples + i;
    output[tailIndex] =
      (output[tailIndex] ?? 0) * (1 - ratio) + (output[i] ?? 0) * ratio;
  }

  return buffer;
}

/**
 * Pure Web Audio API three-track calm companion audio engine.
 * Loaded exclusively via dynamic import() on explicit user activation.
 */
export function createBotFmAudioEngine(): BotFmAudioEngine {
  let ctx: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let ambientBusGain: GainNode | null = null;
  let earconBusGain: GainNode | null = null;
  let voiceDropBusGain: GainNode | null = null;

  let ambientRunning = false;
  let ambientNodes: AudioNode[] = [];
  let ambientSources: (AudioBufferSourceNode | OscillatorNode)[] = [];

  const activeEarconCleanups = new Set<() => void>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  let activeVoiceDropCleanup: (() => void) | null = null;
  let lifecycleGen = 0;
  let voiceDropGen = 0;
  let isDucking = false;
  let status: BotFmEngineStatus = "off";
  let config: BotFmEngineConfig = {
    ambientEnabled: true,
    ambientVolume: 0.35,
    muted: false,
  };

  function scheduleTimer(fn: () => void, delayMs: number) {
    const handle = setTimeout(() => {
      activeTimers.delete(handle);
      fn();
    }, delayMs);
    activeTimers.add(handle);
    return handle;
  }

  function clearAllTimers() {
    for (const handle of activeTimers) {
      clearTimeout(handle);
    }
    activeTimers.clear();
  }

  function baselineAmbientGain(): number {
    return config.ambientEnabled ? clampUnit(config.ambientVolume) : 0;
  }

  function applyGainLevels(rampSec = 0.08) {
    if (!ctx || !masterGain || !ambientBusGain) return;
    const now = ctx.currentTime;
    const targetMaster = config.muted ? 0 : 1;
    masterGain.gain.cancelScheduledValues(now);
    masterGain.gain.setValueAtTime(masterGain.gain.value, now);
    masterGain.gain.linearRampToValueAtTime(targetMaster, now + rampSec);

    const baseline = baselineAmbientGain();
    const targetAmbient = isDucking ? baseline * DJ_DUCK_FACTOR : baseline;
    ambientBusGain.gain.cancelScheduledValues(now);
    ambientBusGain.gain.setValueAtTime(ambientBusGain.gain.value, now);
    ambientBusGain.gain.linearRampToValueAtTime(targetAmbient, now + rampSec);
  }

  function teardownAmbientGraph() {
    for (const source of ambientSources) {
      try {
        source.stop();
      } catch {
        // Already stopped.
      }
      try {
        source.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    for (const node of ambientNodes) {
      try {
        node.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    ambientSources = [];
    ambientNodes = [];
    ambientRunning = false;
  }

  function startAmbientGraph() {
    if (!ctx || !ambientBusGain || ambientRunning) return;

    // Warm low-pass filtered pink noise bed.
    const noiseSource = ctx.createBufferSource();
    noiseSource.buffer = createPinkNoiseBuffer(ctx);
    noiseSource.loop = true;

    const noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = "lowpass";
    noiseFilter.frequency.setValueAtTime(420, ctx.currentTime);
    noiseFilter.Q.setValueAtTime(0.7, ctx.currentTime);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(AMBIENT_NOISE_GAIN, ctx.currentTime);

    noiseSource.connect(noiseFilter);
    noiseFilter.connect(noiseGain);
    noiseGain.connect(ambientBusGain);

    // Gentle warm harmonic pad (A2 + E3 + A3) filtered softly below 360 Hz.
    const padFilter = ctx.createBiquadFilter();
    padFilter.type = "lowpass";
    padFilter.frequency.setValueAtTime(360, ctx.currentTime);
    padFilter.Q.setValueAtTime(0.5, ctx.currentTime);

    const padGain = ctx.createGain();
    padGain.gain.setValueAtTime(AMBIENT_PAD_GAIN, ctx.currentTime);
    padFilter.connect(padGain);
    padGain.connect(ambientBusGain);

    const padFreqs = [
      { hz: 110, detune: -3 },
      { hz: 164.81, detune: 2 },
      { hz: 220, detune: 4 },
    ];
    const padOscillators: OscillatorNode[] = [];
    for (const voice of padFreqs) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(voice.hz, ctx.currentTime);
      osc.detune.setValueAtTime(voice.detune, ctx.currentTime);
      osc.connect(padFilter);
      osc.start();
      padOscillators.push(osc);
    }

    noiseSource.start();
    ambientSources = [noiseSource, ...padOscillators];
    ambientNodes = [noiseFilter, noiseGain, padFilter, padGain];
    ambientRunning = true;
  }

  function ensureContext(): AudioContext | null {
    if (ctx && ctx.state !== "closed") return ctx;
    const AudioCtx = getAudioContextConstructor();
    if (!AudioCtx) {
      status = "unsupported";
      return null;
    }

    ctx = new AudioCtx();
    masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(config.muted ? 0 : 1, ctx.currentTime);
    masterGain.connect(ctx.destination);

    ambientBusGain = ctx.createGain();
    ambientBusGain.gain.setValueAtTime(baselineAmbientGain(), ctx.currentTime);
    ambientBusGain.connect(masterGain);

    earconBusGain = ctx.createGain();
    earconBusGain.gain.setValueAtTime(1, ctx.currentTime);
    earconBusGain.connect(masterGain);

    voiceDropBusGain = ctx.createGain();
    voiceDropBusGain.gain.setValueAtTime(VOICE_DROP_GAIN, ctx.currentTime);
    voiceDropBusGain.connect(masterGain);

    return ctx;
  }

  async function ensureRunning(
    expectedLifecycleGen: number,
  ): Promise<BotFmEngineStatus> {
    const activeCtx = ensureContext();
    if (!activeCtx) {
      status = "unsupported";
      return status;
    }

    if (activeCtx.state === "suspended") {
      try {
        await activeCtx.resume();
      } catch {
        // Autoplay policy blocked resume until explicit user gesture.
      }
    }

    if (
      expectedLifecycleGen !== lifecycleGen ||
      ctx !== activeCtx ||
      activeCtx.state === "closed"
    ) {
      return "off";
    }

    status = activeCtx.state === "running" ? "playing" : "suspended";
    return status;
  }

  function duckTrack1() {
    if (!ctx || !ambientBusGain) return;
    isDucking = true;
    const now = ctx.currentTime;
    const target = baselineAmbientGain() * DJ_DUCK_FACTOR;
    ambientBusGain.gain.cancelScheduledValues(now);
    ambientBusGain.gain.setValueAtTime(ambientBusGain.gain.value, now);
    ambientBusGain.gain.linearRampToValueAtTime(target, now + DJ_DUCK_DOWN_SEC);
  }

  function restoreTrack1() {
    if (!ctx || !ambientBusGain) {
      isDucking = false;
      return;
    }
    isDucking = false;
    const now = ctx.currentTime;
    const baseline = baselineAmbientGain();
    ambientBusGain.gain.cancelScheduledValues(now);
    ambientBusGain.gain.setValueAtTime(ambientBusGain.gain.value, now);
    ambientBusGain.gain.linearRampToValueAtTime(
      baseline,
      now + DJ_RAMP_BACK_SEC,
    );
  }

  function stopActiveVoiceDrop() {
    voiceDropGen += 1;
    const cleanup = activeVoiceDropCleanup;
    activeVoiceDropCleanup = null;
    if (cleanup) {
      cleanup();
    } else if (isDucking) {
      restoreTrack1();
    }
  }

  return {
    async start(nextConfig) {
      const myGen = ++lifecycleGen;
      config = {
        ambientEnabled: nextConfig.ambientEnabled,
        ambientVolume: clampUnit(nextConfig.ambientVolume),
        muted: nextConfig.muted,
      };
      const nextStatus = await ensureRunning(myGen);
      if (myGen !== lifecycleGen || nextStatus === "off") return "off";
      if (nextStatus === "unsupported") return nextStatus;
      if (config.ambientEnabled) {
        startAmbientGraph();
      } else {
        teardownAmbientGraph();
      }
      applyGainLevels(0.12);
      return nextStatus;
    },

    async resume() {
      const myGen = ++lifecycleGen;
      const nextStatus = await ensureRunning(myGen);
      if (myGen !== lifecycleGen || nextStatus === "off") return "off";
      if (
        nextStatus === "playing" &&
        config.ambientEnabled &&
        !ambientRunning
      ) {
        startAmbientGraph();
      }
      applyGainLevels(0.08);
      return nextStatus;
    },

    async suspend() {
      const myGen = ++lifecycleGen;
      if (!ctx || ctx.state === "closed") return;
      const targetCtx = ctx;
      if (targetCtx.state === "running") {
        try {
          await targetCtx.suspend();
        } catch {
          // Ignore browser-specific suspend errors.
        }
      }
      if (
        myGen === lifecycleGen &&
        ctx === targetCtx &&
        targetCtx.state === "suspended"
      ) {
        status = "suspended";
      }
    },

    updateConfig(nextConfig) {
      config = {
        ambientEnabled: nextConfig.ambientEnabled,
        ambientVolume: clampUnit(nextConfig.ambientVolume),
        muted: nextConfig.muted,
      };
      if (!ctx || status === "off") return;
      if (config.ambientEnabled && !ambientRunning) {
        startAmbientGraph();
      } else if (!config.ambientEnabled && ambientRunning) {
        teardownAmbientGraph();
      }
      applyGainLevels(0.08);
    },

    async playEarcon(kind) {
      const myLifecycleGen = lifecycleGen;
      const nextStatus = await ensureRunning(myLifecycleGen);
      if (
        myLifecycleGen !== lifecycleGen ||
        nextStatus !== "playing" ||
        !ctx ||
        ctx.state !== "running" ||
        !earconBusGain
      ) {
        return nextStatus;
      }

      // Track 2 peak gain is strictly 0.25-0.30 relative to Track 1 and NEVER ducks Track 1.
      const track1Reference = config.ambientEnabled
        ? Math.max(0.15, clampUnit(config.ambientVolume))
        : 0.35;
      const basePeakGain = Math.min(
        EARCON_MAX_PEAK_GAIN,
        Math.max(0.04, track1Reference * EARCON_RELATIVE_PEAK_RATIO),
      );
      const now = ctx.currentTime;
      const notes = EARCON_PATTERNS[kind];

      for (const note of notes) {
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = note.waveform;
        osc.frequency.setValueAtTime(note.frequencyHz, now + note.delaySec);

        const startAt = now + note.delaySec;
        const peakAt = startAt + EARCON_ATTACK_SEC;
        const releaseStart = peakAt + note.sustainSec;
        const stopAt = releaseStart + EARCON_RELEASE_SEC;
        const notePeak = Math.min(
          EARCON_MAX_PEAK_GAIN,
          basePeakGain * (note.gainScale ?? 1),
        );

        env.gain.setValueAtTime(0.0001, startAt);
        env.gain.linearRampToValueAtTime(notePeak, peakAt);
        env.gain.setValueAtTime(notePeak, releaseStart);
        env.gain.exponentialRampToValueAtTime(0.0001, stopAt);

        let filter: BiquadFilterNode | null = null;
        if (note.filterHz) {
          filter = ctx.createBiquadFilter();
          filter.type = "lowpass";
          filter.frequency.setValueAtTime(note.filterHz, startAt);
          osc.connect(filter);
          filter.connect(env);
        } else {
          osc.connect(env);
        }
        env.connect(earconBusGain);

        let cleaned = false;
        const cleanupEarcon = (stopOsc: boolean) => {
          if (cleaned) return;
          cleaned = true;
          activeEarconCleanups.delete(cleanupOnStop);
          osc.onended = null;
          if (stopOsc) {
            try {
              osc.stop();
            } catch {
              // Already stopped.
            }
          }
          try {
            osc.disconnect();
          } catch {
            // Already cleaned up.
          }
          if (filter) {
            try {
              filter.disconnect();
            } catch {
              // Already cleaned up.
            }
          }
          try {
            env.disconnect();
          } catch {
            // Already cleaned up.
          }
        };
        const cleanupOnStop = () => cleanupEarcon(true);

        activeEarconCleanups.add(cleanupOnStop);
        osc.onended = () => {
          cleanupEarcon(false);
        };

        osc.start(startAt);
        osc.stop(stopAt + 0.02);
      }

      return nextStatus;
    },

    async playVoiceDrop(audioBase64) {
      if (!audioBase64.trim()) return false;
      const myLifecycleGen = lifecycleGen;
      const nextStatus = await ensureRunning(myLifecycleGen);
      if (
        myLifecycleGen !== lifecycleGen ||
        nextStatus !== "playing" ||
        !ctx ||
        ctx.state !== "running" ||
        !voiceDropBusGain
      ) {
        return false;
      }

      stopActiveVoiceDrop();
      const myGen = voiceDropGen;
      let decoded: AudioBuffer;
      try {
        const bytes = base64ToArrayBuffer(audioBase64);
        decoded = await ctx.decodeAudioData(bytes);
      } catch {
        return false;
      }

      if (
        myLifecycleGen !== lifecycleGen ||
        myGen !== voiceDropGen ||
        !ctx ||
        ctx.state !== "running" ||
        !voiceDropBusGain
      ) {
        return false;
      }

      const source = ctx.createBufferSource();
      source.buffer = decoded;
      source.connect(voiceDropBusGain);
      duckTrack1();

      return await new Promise<boolean>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finish = (played: boolean, stopSource: boolean) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            activeTimers.delete(timer);
            timer = null;
          }
          if (activeVoiceDropCleanup === interrupt) {
            activeVoiceDropCleanup = null;
          }
          source.onended = null;
          if (stopSource) {
            try {
              source.stop();
            } catch {
              // Already stopped.
            }
          }
          try {
            source.disconnect();
          } catch {
            // Already disconnected.
          }
          // Only restore Track 1 if this drop is still the active generation;
          // otherwise a newer drop or stop() owns Track 1 gain state.
          if (myGen === voiceDropGen) {
            restoreTrack1();
          }
          resolve(played);
        };

        const interrupt = () => {
          finish(false, true);
        };
        activeVoiceDropCleanup = interrupt;

        const fallbackMs = Math.max(
          500,
          Math.ceil((decoded.duration || 2) * 1000) + 250,
        );
        timer = scheduleTimer(() => finish(true, false), fallbackMs);

        source.onended = () => {
          finish(true, false);
        };

        try {
          source.start();
        } catch {
          finish(false, false);
        }
      });
    },

    stop() {
      lifecycleGen += 1;
      stopActiveVoiceDrop();
      clearAllTimers();
      teardownAmbientGraph();

      for (const cleanupEarcon of [...activeEarconCleanups]) {
        cleanupEarcon();
      }
      activeEarconCleanups.clear();

      if (ctx) {
        const closing = ctx;
        ctx = null;
        masterGain = null;
        ambientBusGain = null;
        earconBusGain = null;
        voiceDropBusGain = null;
        if (closing.state !== "closed") {
          void closing.close().catch(() => {});
        }
      }
      isDucking = false;
      status = "off";
    },

    getStatus() {
      if (!ctx) return status;
      if (ctx.state === "running") return "playing";
      if (ctx.state === "suspended") return "suspended";
      return status;
    },
  };
}
