import {
  bytesToBase64,
  encodeMonoPcm16Wav,
} from "@/features/voice-companion/wav-utils";

export type WorldRadioAudioEngineStatus =
  | "off"
  | "buffering"
  | "playing"
  | "paused"
  | "error"
  | "unsupported";

export interface WorldRadioAudioEngineCallbacks {
  readonly onStatusChange?: (status: WorldRadioAudioEngineStatus) => void;
  readonly onStreamError?: (reason: string) => void;
}

export interface WorldRadioAudioEngine {
  playStream(
    url: string,
    options?: {
      readonly useCors?: boolean;
      readonly volume?: number;
      readonly muted?: boolean;
      readonly timeoutMs?: number;
    },
  ): Promise<boolean>;
  pause(): void;
  resume(): Promise<boolean>;
  stop(): void;
  suspendSync(): void;
  setVolume(volume: number): void;
  setMuted(muted: boolean): void;
  setDuckFactor(factor: number): void;
  duck(factorOverride?: number): void;
  unduck(): void;
  fadeOutAndPause(durationMs?: number): Promise<void>;
  playTuningStatic(durationMs?: number): void;
  playDetentClick(): void;
  playCalmChime(): void;
  playVoiceDrop(audioBase64: string, duckFactor?: number): Promise<boolean>;
  cancelVoiceDrop?(): void;
  getSpectrum4(): readonly [number, number, number, number];
  getRecentBufferFillRatio(): number;
  captureRecentWavBase64(
    seconds?: number,
  ): { readonly wavBase64: string; readonly durationSec: number } | null;
  clearVolatileBuffer(): void;
  getStatus(): WorldRadioAudioEngineStatus;
}

const TARGET_CAPTURE_RATE_HZ = 16_000;
const MAX_RING_SECONDS = 15;
const RING_CAPACITY_SAMPLES = TARGET_CAPTURE_RATE_HZ * MAX_RING_SECONDS;
const DUCK_DOWN_SEC = 0.12;
const DUCK_RESTORE_SEC = 0.5;
const DEFAULT_STREAM_TIMEOUT_MS = 3_000;

function clampUnit(value: number, fallback = 0.65): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function getAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof globalThis === "undefined") return undefined;
  const scoped = globalThis as typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };
  return scoped.AudioContext ?? scoped.webkitAudioContext;
}

function prefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const clean = base64.includes(",")
    ? base64.slice(base64.indexOf(",") + 1)
    : base64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Pure in-memory 15-second mono 16 kHz PCM ring buffer. Never writes to disk
 * and explicitly zeroes all memory on station switch, stop, or reset.
 */
export class VolatilePcmRingBuffer {
  private readonly buffer = new Float32Array(RING_CAPACITY_SAMPLES);
  private writeIndex = 0;
  private filled = 0;
  private phase = 0;

  pushFrame(samples: Float32Array, inputSampleRateHz: number): void {
    if (
      samples.length === 0 ||
      !Number.isFinite(inputSampleRateHz) ||
      inputSampleRateHz <= 0
    ) {
      return;
    }
    const step = inputSampleRateHz / TARGET_CAPTURE_RATE_HZ;
    let pos = this.phase;
    while (pos < samples.length) {
      const idx = Math.floor(pos);
      const nextIdx = Math.min(samples.length - 1, idx + 1);
      const frac = pos - idx;
      const sample =
        (samples[idx] ?? 0) * (1 - frac) + (samples[nextIdx] ?? 0) * frac;
      this.buffer[this.writeIndex] = sample;
      this.writeIndex = (this.writeIndex + 1) % RING_CAPACITY_SAMPLES;
      if (this.filled < RING_CAPACITY_SAMPLES) {
        this.filled += 1;
      }
      pos += step;
    }
    this.phase = pos - samples.length;
  }

  getFillRatio(): number {
    return Math.min(1, this.filled / RING_CAPACITY_SAMPLES);
  }

  getDurationSec(): number {
    return this.filled / TARGET_CAPTURE_RATE_HZ;
  }

  readRecent(seconds = MAX_RING_SECONDS): Float32Array {
    const requested = Math.max(
      0,
      Math.min(
        this.filled,
        Math.round(
          Math.min(MAX_RING_SECONDS, seconds) * TARGET_CAPTURE_RATE_HZ,
        ),
      ),
    );
    const out = new Float32Array(requested);
    if (requested === 0) return out;
    const start =
      (this.writeIndex - requested + RING_CAPACITY_SAMPLES) %
      RING_CAPACITY_SAMPLES;
    const firstChunk = Math.min(requested, RING_CAPACITY_SAMPLES - start);
    out.set(this.buffer.subarray(start, start + firstChunk), 0);
    if (firstChunk < requested) {
      out.set(this.buffer.subarray(0, requested - firstChunk), firstChunk);
    }
    return out;
  }

  clear(): void {
    this.buffer.fill(0);
    this.writeIndex = 0;
    this.filled = 0;
    this.phase = 0;
  }
}

/**
 * Unified World Radio HTMLAudio + WebAudio engine.
 * - Routes CORS-capable streams (or loopback bridge) through MediaElementAudioSourceNode
 *   for real 4-bar FFT, smooth gain ducking, and volatile 15s RAM PCM capture.
 * - Falls back cleanly to direct HTMLAudio volume control if a remote stream blocks CORS.
 * - Synthesizes 0 KB shortwave static sweeps, tactile detent clicks, and calm chimes.
 */
export function createWorldRadioAudioEngine(
  callbacks: WorldRadioAudioEngineCallbacks = {},
): WorldRadioAudioEngine {
  let ctx: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let streamBusGain: GainNode | null = null;
  let sfxBusGain: GainNode | null = null;
  let voiceBusGain: GainNode | null = null;
  let analyser: AnalyserNode | null = null;
  let fftBins: Uint8Array<ArrayBuffer> | null = null;
  let captureNode: ScriptProcessorNode | null = null;
  let captureMuteGain: GainNode | null = null;
  let pinkNoiseBuffer: AudioBuffer | null = null;

  let audioEl: HTMLAudioElement | null = null;
  let mediaSource: MediaElementAudioSourceNode | null = null;
  let usingWebAudioStream = false;

  const ringBuffer = new VolatilePcmRingBuffer();

  let status: WorldRadioAudioEngineStatus = "off";
  let volume = 0.72;
  let muted = false;
  let duckFactor = 0.2;
  let isDucked = false;
  let activeStreamGen = 0;
  let activeVoiceDropGen = 0;
  // Separates async decode/start request generation from duck ownership:
  // music stays ducked strictly while `activeVoiceDropSources.size > 0` or
  // during the synchronous handoff replacing an active drop (`replacingVoiceDrop`).
  let replacingVoiceDrop = false;
  const activeVoiceDropSources = new Set<AudioBufferSourceNode>();
  const activeVoiceDropWaitCancels = new Set<() => void>();
  let activeStreamTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelPendingAttach: (() => void) | null = null;
  let htmlDuckTimer: ReturnType<typeof setInterval> | null = null;

  function stopTrackedVoiceDropSources(): void {
    for (const src of [...activeVoiceDropSources]) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // Already stopped.
      }
      try {
        src.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    activeVoiceDropSources.clear();
    for (const cancelWait of [...activeVoiceDropWaitCancels]) {
      cancelWait();
    }
    activeVoiceDropWaitCancels.clear();
  }

  function cancelVoiceDrops(): void {
    activeVoiceDropGen += 1;
    stopTrackedVoiceDropSources();
    if (isDucked) {
      isDucked = false;
      applyEffectiveVolume(0.05);
    }
  }

  function setStatus(next: WorldRadioAudioEngineStatus): void {
    if (status === next) return;
    status = next;
    callbacks.onStatusChange?.(next);
  }

  function clearStreamTimer(): void {
    if (activeStreamTimer !== null) {
      clearTimeout(activeStreamTimer);
      activeStreamTimer = null;
    }
  }

  function clearHtmlDuckTimer(): void {
    if (htmlDuckTimer !== null) {
      clearInterval(htmlDuckTimer);
      htmlDuckTimer = null;
    }
  }

  function ensureContext(): AudioContext | null {
    if (ctx && ctx.state !== "closed") return ctx;
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      masterGain = ctx.createGain();
      masterGain.gain.setValueAtTime(muted ? 0 : 1, ctx.currentTime);
      masterGain.connect(ctx.destination);

      streamBusGain = ctx.createGain();
      streamBusGain.gain.setValueAtTime(
        isDucked ? volume * duckFactor : volume,
        ctx.currentTime,
      );

      analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.72;
      fftBins = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));

      streamBusGain.connect(analyser);
      analyser.connect(masterGain);

      sfxBusGain = ctx.createGain();
      sfxBusGain.gain.setValueAtTime(1, ctx.currentTime);
      sfxBusGain.connect(masterGain);

      voiceBusGain = ctx.createGain();
      voiceBusGain.gain.setValueAtTime(0.9, ctx.currentTime);
      voiceBusGain.connect(masterGain);

      // Volatile in-memory PCM tap (zero output gain so audio is never doubled).
      if (typeof ctx.createScriptProcessor === "function") {
        try {
          captureNode = ctx.createScriptProcessor(2048, 1, 1);
          captureMuteGain = ctx.createGain();
          captureMuteGain.gain.setValueAtTime(0, ctx.currentTime);
          captureNode.onaudioprocess = (event: AudioProcessingEvent) => {
            if (status !== "playing" || !usingWebAudioStream) return;
            const input = event.inputBuffer.getChannelData(0);
            if (input.length > 0 && ctx) {
              ringBuffer.pushFrame(input, ctx.sampleRate || 44_100);
            }
          };
          streamBusGain.connect(captureNode);
          captureNode.connect(captureMuteGain);
          captureMuteGain.connect(ctx.destination);
        } catch {
          captureNode = null;
          captureMuteGain = null;
        }
      }

      return ctx;
    } catch {
      ctx = null;
      return null;
    }
  }

  function ensurePinkNoiseBuffer(audioCtx: AudioContext): AudioBuffer {
    if (pinkNoiseBuffer && pinkNoiseBuffer.sampleRate === audioCtx.sampleRate) {
      return pinkNoiseBuffer;
    }
    const sampleRate = audioCtx.sampleRate || 44_100;
    const length = Math.max(1024, Math.floor(sampleRate * 1.2));
    const buffer = audioCtx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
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
      const sample = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.08;
      b6 = white * 0.115926;
      data[i] = Math.max(-0.8, Math.min(0.8, sample));
    }
    pinkNoiseBuffer = buffer;
    return buffer;
  }

  function applyEffectiveVolume(rampSec = 0.08): void {
    const targetStream = muted ? 0 : isDucked ? volume * duckFactor : volume;
    if (ctx && masterGain && streamBusGain) {
      const now = ctx.currentTime;
      masterGain.gain.cancelScheduledValues(now);
      masterGain.gain.setValueAtTime(masterGain.gain.value, now);
      masterGain.gain.linearRampToValueAtTime(muted ? 0 : 1, now + rampSec);

      streamBusGain.gain.cancelScheduledValues(now);
      streamBusGain.gain.setValueAtTime(streamBusGain.gain.value, now);
      streamBusGain.gain.linearRampToValueAtTime(
        isDucked ? volume * duckFactor : volume,
        now + rampSec,
      );
    }
    if (audioEl && !usingWebAudioStream) {
      audioEl.muted = muted;
      animateHtmlAudioVolume(audioEl, targetStream, Math.round(rampSec * 1000));
    }
  }

  function animateHtmlAudioVolume(
    el: HTMLAudioElement,
    target: number,
    durationMs: number,
  ): void {
    clearHtmlDuckTimer();
    const clampedTarget = clampUnit(target, 0);
    if (durationMs <= 20) {
      el.volume = clampedTarget;
      return;
    }
    const startVal = el.volume;
    const steps = Math.max(1, Math.round(durationMs / 25));
    let step = 0;
    htmlDuckTimer = setInterval(() => {
      step += 1;
      const ratio = Math.min(1, step / steps);
      el.volume = clampUnit(
        startVal + (clampedTarget - startVal) * ratio,
        clampedTarget,
      );
      if (ratio >= 1) {
        clearHtmlDuckTimer();
      }
    }, 25);
  }

  function clearPendingAttach(): void {
    if (cancelPendingAttach) {
      const cancel = cancelPendingAttach;
      cancelPendingAttach = null;
      cancel();
    }
  }

  function disposeDetachedAudioElement(el: HTMLAudioElement): void {
    el.onplaying = null;
    el.oncanplay = null;
    el.onerror = null;
    el.onstalled = null;
    try {
      el.pause();
      el.removeAttribute("src");
      el.load();
    } catch {
      // Ignore jsdom / detached audio cleanup errors.
    }
  }

  function teardownAudioElement(): void {
    clearPendingAttach();
    clearStreamTimer();
    clearHtmlDuckTimer();
    if (mediaSource) {
      try {
        mediaSource.disconnect();
      } catch {
        // Already disconnected.
      }
      mediaSource = null;
    }
    if (audioEl) {
      disposeDetachedAudioElement(audioEl);
      audioEl = null;
    }
    usingWebAudioStream = false;
  }

  async function tryAttachAndPlay(
    url: string,
    useCors: boolean,
    timeoutMs: number,
    myGen: number,
  ): Promise<boolean> {
    if (typeof Audio === "undefined") {
      if (myGen === activeStreamGen) setStatus("unsupported");
      return false;
    }
    if (myGen !== activeStreamGen) return false;
    teardownAudioElement();

    const el = new Audio();
    el.preload = "none";
    if (useCors) {
      el.crossOrigin = "anonymous";
    }
    el.src = url;
    audioEl = el;

    let routedWebAudio = false;
    if (useCors) {
      const audioCtx = ensureContext();
      if (
        audioCtx &&
        streamBusGain &&
        typeof audioCtx.createMediaElementSource === "function"
      ) {
        try {
          if (audioCtx.state === "suspended") {
            await audioCtx.resume().catch(() => {});
          }
          if (myGen !== activeStreamGen || audioEl !== el) {
            if (audioEl !== el) disposeDetachedAudioElement(el);
            return false;
          }
          mediaSource = audioCtx.createMediaElementSource(el);
          mediaSource.connect(streamBusGain);
          routedWebAudio = true;
        } catch {
          routedWebAudio = false;
        }
      }
    }

    if (myGen !== activeStreamGen || audioEl !== el) {
      if (audioEl !== el) disposeDetachedAudioElement(el);
      return false;
    }

    usingWebAudioStream = routedWebAudio;
    if (!routedWebAudio) {
      el.muted = muted;
      el.volume = isDucked ? volume * duckFactor : volume;
    } else {
      el.muted = false;
      el.volume = 1;
      applyEffectiveVolume(0.08);
    }

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      let localTimer: ReturnType<typeof setTimeout> | null = null;
      const clearLocalTimer = () => {
        if (localTimer !== null) {
          clearTimeout(localTimer);
          if (activeStreamTimer === localTimer) {
            activeStreamTimer = null;
          }
          localTimer = null;
        }
      };
      const done = (ok: boolean, reason?: string) => {
        if (settled) return;
        settled = true;
        clearLocalTimer();
        if (cancelPendingAttach === abortAttach) {
          cancelPendingAttach = null;
        }
        el.onplaying = null;
        el.oncanplay = null;
        el.onerror = null;
        if (myGen !== activeStreamGen || audioEl !== el) {
          if (audioEl !== el) disposeDetachedAudioElement(el);
          resolve(false);
          return;
        }
        if (ok) {
          setStatus("playing");
          resolve(true);
        } else {
          if (reason) callbacks.onStreamError?.(reason);
          resolve(false);
        }
      };
      const abortAttach = () => done(false);
      cancelPendingAttach = abortAttach;

      localTimer = setTimeout(() => {
        done(false, "timeout");
      }, timeoutMs);
      activeStreamTimer = localTimer;

      el.onplaying = () => done(true);
      el.oncanplay = () => {
        if (!el.paused) done(true);
      };
      el.onerror = () => done(false, "media_error");

      try {
        void Promise.resolve(el.play())
          .then(() => {
            // Some browsers resolve play() right as playback begins.
            if (!el.paused && el.readyState >= 2) {
              done(true);
            }
          })
          .catch(() => {
            done(false, "play_rejected");
          });
      } catch {
        done(false, "play_threw");
      }
    });
  }

  return {
    async playStream(url, options = {}) {
      const myGen = ++activeStreamGen;
      ringBuffer.clear();
      if (options.volume !== undefined)
        volume = clampUnit(options.volume, volume);
      if (options.muted !== undefined) muted = options.muted;
      const timeoutMs = options.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
      const preferCors = options.useCors !== false;

      setStatus("buffering");

      // Attempt CORS-enabled WebAudio path first; if blocked by remote server
      // CORS policy, fall back transparently to direct HTMLAudio element mode.
      const primaryOk = await tryAttachAndPlay(
        url,
        preferCors,
        timeoutMs,
        myGen,
      );
      if (primaryOk) return true;
      if (myGen !== activeStreamGen) return false;

      if (preferCors) {
        const fallbackOk = await tryAttachAndPlay(url, false, timeoutMs, myGen);
        if (fallbackOk) return true;
      }

      if (myGen === activeStreamGen) {
        teardownAudioElement();
        setStatus("error");
      }
      return false;
    },

    pause() {
      activeStreamGen += 1;
      cancelVoiceDrops();
      clearPendingAttach();
      clearStreamTimer();
      if (audioEl) {
        try {
          audioEl.pause();
        } catch {
          // Ignore pause errors.
        }
      }
      if (status !== "off") {
        setStatus("paused");
      }
    },

    async resume() {
      const myGen = activeStreamGen;
      const targetEl = audioEl;
      if (ctx && ctx.state === "suspended") {
        try {
          await ctx.resume();
        } catch {
          // Autoplay policy may block resume.
        }
      }
      if (myGen !== activeStreamGen || audioEl !== targetEl || !targetEl) {
        return false;
      }
      try {
        await targetEl.play();
        if (myGen !== activeStreamGen || audioEl !== targetEl) {
          return false;
        }
        setStatus("playing");
        return true;
      } catch {
        if (myGen === activeStreamGen) {
          setStatus("error");
        }
        return false;
      }
    },

    stop() {
      activeStreamGen += 1;
      cancelVoiceDrops();
      ringBuffer.clear();
      teardownAudioElement();
      isDucked = false;
      if (ctx) {
        const closing = ctx;
        ctx = null;
        masterGain = null;
        streamBusGain = null;
        sfxBusGain = null;
        voiceBusGain = null;
        analyser = null;
        fftBins = null;
        captureNode = null;
        captureMuteGain = null;
        pinkNoiseBuffer = null;
        if (closing.state !== "closed") {
          void closing.close().catch(() => {});
        }
      }
      setStatus("off");
    },

    suspendSync() {
      activeStreamGen += 1;
      cancelVoiceDrops();
      clearPendingAttach();
      clearStreamTimer();
      clearHtmlDuckTimer();
      ringBuffer.clear();
      if (audioEl) {
        try {
          audioEl.pause();
        } catch {
          // Ignore pause errors.
        }
      }
      if (ctx && ctx.state === "running") {
        void ctx.suspend().catch(() => {});
      }
      if (status !== "off") {
        setStatus("paused");
      }
    },

    setVolume(next) {
      volume = clampUnit(next, volume);
      applyEffectiveVolume(0.08);
    },

    setMuted(next) {
      muted = next;
      applyEffectiveVolume(0.05);
    },

    setDuckFactor(factor) {
      duckFactor = Math.max(0.05, Math.min(0.8, factor));
      if (isDucked) applyEffectiveVolume(0.08);
    },

    duck(factorOverride) {
      if (factorOverride !== undefined) {
        duckFactor = Math.max(0.05, Math.min(0.8, factorOverride));
      }
      isDucked = true;
      applyEffectiveVolume(DUCK_DOWN_SEC);
    },

    unduck() {
      isDucked = false;
      applyEffectiveVolume(DUCK_RESTORE_SEC);
    },

    async fadeOutAndPause(durationMs = 2_500) {
      const startGen = activeStreamGen;
      const sec = Math.max(0.1, durationMs / 1000);
      if (ctx && streamBusGain) {
        const now = ctx.currentTime;
        streamBusGain.gain.cancelScheduledValues(now);
        streamBusGain.gain.setValueAtTime(streamBusGain.gain.value, now);
        streamBusGain.gain.linearRampToValueAtTime(0.0001, now + sec);
      } else if (audioEl) {
        animateHtmlAudioVolume(audioEl, 0, durationMs);
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, durationMs);
      });
      if (activeStreamGen !== startGen) return;
      this.pause();
      applyEffectiveVolume(0.05);
    },

    playTuningStatic(durationMs = 240) {
      if (muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || !sfxBusGain) return;
      if (audioCtx.state === "suspended") {
        void audioCtx.resume().catch(() => {});
      }
      try {
        const now = audioCtx.currentTime;
        const durSec = Math.max(0.08, Math.min(0.6, durationMs / 1000));
        const src = audioCtx.createBufferSource();
        src.buffer = ensurePinkNoiseBuffer(audioCtx);
        const filter = audioCtx.createBiquadFilter();
        filter.type = "bandpass";
        filter.Q.setValueAtTime(2.4, now);
        filter.frequency.setValueAtTime(1_650, now);
        filter.frequency.exponentialRampToValueAtTime(780, now + durSec);

        const env = audioCtx.createGain();
        env.gain.setValueAtTime(0.0001, now);
        env.gain.linearRampToValueAtTime(0.065, now + 0.025);
        env.gain.exponentialRampToValueAtTime(0.0001, now + durSec);

        src.connect(filter);
        filter.connect(env);
        env.connect(sfxBusGain);
        src.onended = () => {
          src.disconnect();
          filter.disconnect();
          env.disconnect();
        };
        src.start(now);
        src.stop(now + durSec + 0.02);
      } catch {
        // Ignore transient SFX scheduling failures.
      }
    },

    playDetentClick() {
      if (muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || !sfxBusGain) return;
      if (audioCtx.state === "suspended") {
        void audioCtx.resume().catch(() => {});
      }
      try {
        const now = audioCtx.currentTime;
        const osc = audioCtx.createOscillator();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(1_850, now);
        osc.frequency.exponentialRampToValueAtTime(420, now + 0.016);

        const env = audioCtx.createGain();
        env.gain.setValueAtTime(0.0001, now);
        env.gain.linearRampToValueAtTime(0.04, now + 0.002);
        env.gain.exponentialRampToValueAtTime(0.0001, now + 0.018);

        osc.connect(env);
        env.connect(sfxBusGain);
        osc.onended = () => {
          osc.disconnect();
          env.disconnect();
        };
        osc.start(now);
        osc.stop(now + 0.022);
      } catch {
        // Ignore transient click errors.
      }
    },

    playCalmChime() {
      if (muted || status !== "playing") return;
      const audioCtx = ensureContext();
      if (!audioCtx || !sfxBusGain) return;
      if (audioCtx.state === "suspended") {
        void audioCtx.resume().catch(() => {});
      }
      try {
        const now = audioCtx.currentTime;
        const freqs = [523.25, 659.25, 783.99];
        freqs.forEach((hz, idx) => {
          const startAt = now + idx * 0.14;
          const osc = audioCtx.createOscillator();
          osc.type = "sine";
          osc.frequency.setValueAtTime(hz, startAt);
          const env = audioCtx.createGain();
          env.gain.setValueAtTime(0.0001, startAt);
          env.gain.linearRampToValueAtTime(0.09, startAt + 0.04);
          env.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.65);
          osc.connect(env);
          env.connect(sfxBusGain!);
          osc.onended = () => {
            osc.disconnect();
            env.disconnect();
          };
          osc.start(startAt);
          osc.stop(startAt + 0.68);
        });
      } catch {
        // Ignore transient chime errors.
      }
    },

    cancelVoiceDrop() {
      cancelVoiceDrops();
    },

    async playVoiceDrop(audioBase64, factorOverride) {
      if (!audioBase64.trim() || muted || status !== "playing") return false;
      const myStreamGen = activeStreamGen;
      const myDropGen = ++activeVoiceDropGen;
      const audioCtx = ensureContext();
      if (!audioCtx || !voiceBusGain) return false;
      const isStillLive = () =>
        myStreamGen === activeStreamGen &&
        myDropGen === activeVoiceDropGen &&
        status === "playing" &&
        !muted;
      if (!isStillLive()) return false;
      if (audioCtx.state === "suspended") {
        try {
          await audioCtx.resume();
        } catch {
          return false;
        }
      }
      if (!isStillLive()) return false;
      let decoded: AudioBuffer;
      try {
        decoded = await audioCtx.decodeAudioData(
          base64ToArrayBuffer(audioBase64),
        );
      } catch {
        if (activeVoiceDropSources.size === 0 && isDucked) {
          this.unduck();
        }
        return false;
      }
      if (!isStillLive()) {
        if (activeVoiceDropSources.size === 0 && isDucked) {
          this.unduck();
        }
        return false;
      }

      // Stop and disconnect any prior in-flight voice drop source(s) before
      // starting the new one so overlapping drops never leak audio nodes across
      // suspend/resume cycles, holding duck continuously across the synchronous swap.
      const source = audioCtx.createBufferSource();
      source.buffer = decoded;
      source.connect(voiceBusGain);
      replacingVoiceDrop = true;
      try {
        stopTrackedVoiceDropSources();
        this.duck(factorOverride ?? duckFactor);
        activeVoiceDropSources.add(source);
      } finally {
        replacingVoiceDrop = false;
      }

      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean, stopSource: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          activeVoiceDropWaitCancels.delete(abortWait);
          activeVoiceDropSources.delete(source);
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
          // Restore music volume whenever NO voice drop source remains active
          // (regardless of whether a newer request incremented activeVoiceDropGen
          // and failed decoding).
          if (
            !replacingVoiceDrop &&
            activeVoiceDropSources.size === 0 &&
            isDucked
          ) {
            this.unduck();
          }
          resolve(ok);
        };
        const abortWait = () => finish(false, true);
        activeVoiceDropWaitCancels.add(abortWait);
        const fallbackMs = Math.max(
          500,
          Math.ceil((decoded.duration || 2) * 1000) + 300,
        );
        const timer = setTimeout(() => finish(true, false), fallbackMs);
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

    getSpectrum4() {
      if (status !== "playing" || muted || prefersReducedMotion()) {
        return [0, 0, 0, 0];
      }
      if (analyser && fftBins && usingWebAudioStream) {
        analyser.getByteFrequencyData(fftBins);
        const binCount = fftBins.length;
        const bands: [number, number, number, number] = [0, 0, 0, 0];
        const ranges: readonly [number, number][] = [
          [1, Math.max(2, Math.floor(binCount * 0.14))],
          [
            Math.max(2, Math.floor(binCount * 0.14)),
            Math.max(4, Math.floor(binCount * 0.32)),
          ],
          [
            Math.max(4, Math.floor(binCount * 0.32)),
            Math.max(8, Math.floor(binCount * 0.58)),
          ],
          [
            Math.max(8, Math.floor(binCount * 0.58)),
            Math.max(12, Math.floor(binCount * 0.88)),
          ],
        ];
        for (let b = 0; b < 4; b += 1) {
          const [start, end] = ranges[b]!;
          let sum = 0;
          let count = 0;
          for (let i = start; i < end && i < binCount; i += 1) {
            sum += fftBins[i] ?? 0;
            count += 1;
          }
          bands[b] = count > 0 ? Math.min(1, sum / (count * 210)) : 0;
        }
        return bands;
      }
      // Direct HTMLAudio CORS-fallback: quiet low-amplitude floor indicator when live.
      return [0.22, 0.34, 0.28, 0.18];
    },

    getRecentBufferFillRatio() {
      return ringBuffer.getFillRatio();
    },

    captureRecentWavBase64(seconds = MAX_RING_SECONDS) {
      const samples = ringBuffer.readRecent(seconds);
      if (samples.length < TARGET_CAPTURE_RATE_HZ * 0.5) {
        return null;
      }
      const wavBytes = encodeMonoPcm16Wav(samples, TARGET_CAPTURE_RATE_HZ);
      return {
        wavBase64: bytesToBase64(wavBytes),
        durationSec: Number(
          (samples.length / TARGET_CAPTURE_RATE_HZ).toFixed(1),
        ),
      };
    },

    clearVolatileBuffer() {
      ringBuffer.clear();
    },

    getStatus() {
      return status;
    },
  };
}
