import {
  pauseBotFmForExclusiveAudio,
  registerBotFmExclusiveAudioListener,
} from "@/features/bot-fm/store";

/**
 * Zero-asset Web Audio mechanical micro-soundscape for Surprise me and Catch up.
 * Strictly muted by default and arbitrates exclusively with Bot FM so tactile
 * clicks never collide with active ambient audio.
 */
export interface RoomDeckSoundController {
  readonly dispose: () => void;
  readonly playInboxZero: () => void;
  readonly playLand: () => void;
  readonly playMarkRead: () => void;
  readonly playStep: () => void;
  readonly playTick: (progress?: number) => void;
  readonly setEnabled: (enabled: boolean) => void;
}

type AudioContextCtor = typeof AudioContext;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioContextCtor })
      .webkitAudioContext;
  return typeof ctor === "function" ? ctor : null;
}

export function createRoomDeckSoundController(
  onForcedMute?: () => void,
): RoomDeckSoundController {
  let enabled = false;
  let ctx: AudioContext | null = null;

  const ensureContext = (): AudioContext | null => {
    if (!enabled) return null;
    if (!ctx) {
      const Ctor = resolveAudioContextCtor();
      if (!Ctor) return null;
      try {
        ctx = new Ctor();
      } catch {
        return null;
      }
    }
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    return ctx;
  };

  const unregisterExclusive = registerBotFmExclusiveAudioListener(() => {
    if (!enabled) return;
    enabled = false;
    onForcedMute?.();
  });

  const scheduleTone = (
    audio: AudioContext,
    options: {
      type: OscillatorType;
      startHz: number;
      endHz: number;
      delaySec?: number;
      attackSec: number;
      durationSec: number;
      peakGain: number;
    },
  ) => {
    const start = audio.currentTime + (options.delaySec ?? 0);
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = options.type;
    osc.frequency.setValueAtTime(options.startHz, start);
    if (options.endHz !== options.startHz) {
      osc.frequency.exponentialRampToValueAtTime(
        options.endHz,
        start + options.durationSec * 0.72,
      );
    }
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(
      options.peakGain,
      start + options.attackSec,
    );
    gain.gain.exponentialRampToValueAtTime(0.0001, start + options.durationSec);
    osc.connect(gain);
    gain.connect(audio.destination);
    osc.start(start);
    osc.stop(start + options.durationSec + 0.015);
  };

  return {
    dispose() {
      enabled = false;
      unregisterExclusive();
      if (ctx) {
        const current = ctx;
        ctx = null;
        void current.close().catch(() => {});
      }
    },
    playInboxZero() {
      const audio = ensureContext();
      if (!audio) return;
      // Soft Town Fmaj9 resolution arpeggio.
      const freqs = [349.23, 440, 523.25, 659.25, 783.99];
      freqs.forEach((freq, idx) => {
        scheduleTone(audio, {
          attackSec: 0.08,
          delaySec: idx * 0.045,
          durationSec: 0.72,
          endHz: freq,
          peakGain: 0.019,
          startHz: freq,
          type: "triangle",
        });
      });
    },
    playLand() {
      const audio = ensureContext();
      if (!audio) return;
      // Crisp muted wooden/glass fifth dyad (C5 + G5).
      scheduleTone(audio, {
        attackSec: 0.008,
        durationSec: 0.19,
        endHz: 523.25,
        peakGain: 0.024,
        startHz: 523.25,
        type: "triangle",
      });
      scheduleTone(audio, {
        attackSec: 0.012,
        delaySec: 0.025,
        durationSec: 0.22,
        endHz: 783.99,
        peakGain: 0.016,
        startHz: 783.99,
        type: "sine",
      });
    },
    playMarkRead() {
      const audio = ensureContext();
      if (!audio) return;
      scheduleTone(audio, {
        attackSec: 0.006,
        durationSec: 0.075,
        endHz: 790,
        peakGain: 0.02,
        startHz: 540,
        type: "sine",
      });
    },
    playStep() {
      const audio = ensureContext();
      if (!audio) return;
      scheduleTone(audio, {
        attackSec: 0.004,
        durationSec: 0.036,
        endHz: 430,
        peakGain: 0.014,
        startHz: 620,
        type: "sine",
      });
    },
    playTick(progress = 0) {
      const audio = ensureContext();
      if (!audio) return;
      const clamped = Math.max(0, Math.min(1, progress));
      const startHz = 920 - clamped * 210;
      const endHz = 560 - clamped * 110;
      scheduleTone(audio, {
        attackSec: 0.003,
        durationSec: 0.032,
        endHz,
        peakGain: 0.017,
        startHz,
        type: "sine",
      });
    },
    setEnabled(nextEnabled: boolean) {
      enabled = nextEnabled;
      if (enabled) {
        pauseBotFmForExclusiveAudio();
        ensureContext();
      } else if (ctx && ctx.state === "running") {
        void ctx.suspend().catch(() => {});
      }
    },
  };
}
