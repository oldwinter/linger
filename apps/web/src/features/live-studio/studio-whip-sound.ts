/**
 * Pure Web Audio API bullwhip crack synthesizer for Live Studio.
 * Zero external audio assets; fails silently when Web Audio is unavailable.
 */

import { pauseBotFmForExclusiveAudio } from "@/features/bot-fm/store";

const WHIP_SOUND_STORAGE_KEY = "linger.live-studio.whip-sound";
const IDLE_SUSPEND_DELAY_MS = 3_000;

type AudioContextCtor = typeof AudioContext;

let sharedCtx: AudioContext | null = null;
let sharedNoiseBuffer: AudioBuffer | null = null;
let idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
let activePlaybackCount = 0;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioContextCtor })
      .webkitAudioContext;
  return typeof ctor === "function" ? ctor : null;
}

function cancelIdleSuspendTimer(): void {
  if (idleSuspendTimer !== null) {
    clearTimeout(idleSuspendTimer);
    idleSuspendTimer = null;
  }
}

function scheduleIdleSuspend(ctx: AudioContext): void {
  cancelIdleSuspendTimer();
  idleSuspendTimer = setTimeout(() => {
    idleSuspendTimer = null;
    if (activePlaybackCount > 0 || sharedCtx !== ctx) return;
    if (ctx.state === "running" && typeof ctx.suspend === "function") {
      void ctx.suspend().catch(() => {});
    }
  }, IDLE_SUSPEND_DELAY_MS);
}

function getAudioContext(): AudioContext | null {
  cancelIdleSuspendTimer();
  if (sharedCtx && sharedCtx.state === "closed") {
    sharedCtx = null;
    sharedNoiseBuffer = null;
  }
  if (!sharedCtx) {
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return null;
    try {
      sharedCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (
    sharedCtx.state === "suspended" &&
    typeof sharedCtx.resume === "function"
  ) {
    void sharedCtx.resume().catch(() => {});
  }
  return sharedCtx;
}

/** Resets singleton Web Audio state between unit tests. */
export function resetWhipSoundStateForTest(): void {
  cancelIdleSuspendTimer();
  activePlaybackCount = 0;
  sharedCtx = null;
  sharedNoiseBuffer = null;
}

function getNoiseBuffer(ctx: AudioContext): AudioBuffer | null {
  if (sharedNoiseBuffer && sharedNoiseBuffer.sampleRate === ctx.sampleRate) {
    return sharedNoiseBuffer;
  }
  try {
    const length = Math.max(1, Math.floor(ctx.sampleRate * 0.16));
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) {
      channel[i] = Math.random() * 2 - 1;
    }
    sharedNoiseBuffer = buffer;
    return buffer;
  } catch {
    return null;
  }
}

export function readWhipSoundEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(WHIP_SOUND_STORAGE_KEY);
    return raw !== "off";
  } catch {
    return true;
  }
}

export function writeWhipSoundEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WHIP_SOUND_STORAGE_KEY, enabled ? "on" : "off");
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

/**
 * Plays a crisp, restrained ~140ms synthesized whip crack:
 *   1. Fast upward bandpass air whoosh (0..75ms)
 *   2. Sharp high-passed sonic snap at 70ms (45ms decay)
 * Slightly lifts pitch on rapid combos so consecutive cracks feel playful.
 */
export function playWhipCrackSound(comboCount = 1): void {
  pauseBotFmForExclusiveAudio();
  const ctx = getAudioContext();
  if (!ctx) return;
  const noiseBuffer = getNoiseBuffer(ctx);
  if (!noiseBuffer) return;

  let playbackTracked = false;
  let playbackFinished = false;
  const finishPlayback = () => {
    if (playbackFinished) return;
    playbackFinished = true;
    activePlaybackCount = Math.max(0, activePlaybackCount - 1);
    if (activePlaybackCount === 0) {
      scheduleIdleSuspend(ctx);
    }
  };

  try {
    cancelIdleSuspendTimer();
    const now = ctx.currentTime;
    const pitchBoost = 1 + Math.min(Math.max(0, comboCount - 1), 6) * 0.045;

    // Layer 1: Air whoosh sweep
    const whooshSrc = ctx.createBufferSource();
    whooshSrc.buffer = noiseBuffer;
    const whooshFilter = ctx.createBiquadFilter();
    whooshFilter.type = "bandpass";
    whooshFilter.Q.setValueAtTime(2.6, now);
    whooshFilter.frequency.setValueAtTime(360 * pitchBoost, now);
    whooshFilter.frequency.exponentialRampToValueAtTime(
      1950 * pitchBoost,
      now + 0.072,
    );

    const whooshGain = ctx.createGain();
    whooshGain.gain.setValueAtTime(0.0001, now);
    whooshGain.gain.exponentialRampToValueAtTime(0.11, now + 0.055);
    whooshGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.088);

    whooshSrc.connect(whooshFilter);
    whooshFilter.connect(whooshGain);
    whooshGain.connect(ctx.destination);
    whooshSrc.start(now);
    whooshSrc.stop(now + 0.095);

    // Layer 2: Crisp whip-tip sonic snap ("CRACK!")
    const snapStart = now + 0.068;
    const snapSrc = ctx.createBufferSource();
    snapSrc.buffer = noiseBuffer;
    const snapFilter = ctx.createBiquadFilter();
    snapFilter.type = "highpass";
    snapFilter.frequency.setValueAtTime(2200 * pitchBoost, snapStart);

    const snapGain = ctx.createGain();
    snapGain.gain.setValueAtTime(0.0001, snapStart);
    snapGain.gain.exponentialRampToValueAtTime(0.24, snapStart + 0.004);
    snapGain.gain.exponentialRampToValueAtTime(0.0001, snapStart + 0.048);

    snapSrc.connect(snapFilter);
    snapFilter.connect(snapGain);
    snapGain.connect(ctx.destination);
    activePlaybackCount += 1;
    playbackTracked = true;
    snapSrc.onended = finishPlayback;
    snapSrc.start(snapStart);
    snapSrc.stop(snapStart + 0.055);

    // Layer 3: Subtle crisp wooden pop transient
    const popOsc = ctx.createOscillator();
    popOsc.type = "triangle";
    popOsc.frequency.setValueAtTime(1450 * pitchBoost, snapStart);
    popOsc.frequency.exponentialRampToValueAtTime(
      310 * pitchBoost,
      snapStart + 0.032,
    );

    const popGain = ctx.createGain();
    popGain.gain.setValueAtTime(0.0001, snapStart);
    popGain.gain.exponentialRampToValueAtTime(0.1, snapStart + 0.003);
    popGain.gain.exponentialRampToValueAtTime(0.0001, snapStart + 0.036);

    popOsc.connect(popGain);
    popGain.connect(ctx.destination);
    popOsc.start(snapStart);
    popOsc.stop(snapStart + 0.042);
  } catch {
    if (playbackTracked) {
      finishPlayback();
    } else if (activePlaybackCount === 0) {
      scheduleIdleSuspend(ctx);
    }
    // Ignore transient Web Audio scheduling failures.
  }
}
