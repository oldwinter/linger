import {
  pauseBotFmForExclusiveAudio,
  registerBotFmExclusiveAudioListener,
} from "@/features/bot-fm/store";

export interface FactorySoundController {
  readonly dispose: () => void;
  readonly playApprove: (cascadeIndex?: number) => void;
  readonly playDrop: () => void;
  readonly playPickup: () => void;
  readonly playSwitch: () => void;
  readonly setEnabled: (enabled: boolean) => void;
}

type AudioContextCtor = typeof AudioContext;

const APPROVE_SCALE_HZ = [523.25, 587.33, 659.25, 783.99, 880, 1046.5] as const;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioContextCtor })
      .webkitAudioContext;
  return typeof ctor === "function" ? ctor : null;
}

/**
 * Optional, muted-by-default Web Audio foley synthesizer for Software Factory
 * card flights, drops, approvals, and theme switches. Zero audio files and
 * clean Bot FM exclusive-audio participation.
 */
export function createFactorySoundController(
  onForcedMute?: () => void,
): FactorySoundController {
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

  const playTone = (
    freq: number,
    duration = 0.09,
    type: OscillatorType = "sine",
    gainLevel = 0.045,
    delay = 0,
  ) => {
    const audio = ensureContext();
    if (!audio) return;
    try {
      const now = audio.currentTime + delay;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(gainLevel, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    } catch {
      // Audio playback is purely decorative; swallow browser policy rejections.
    }
  };

  const unregisterExclusive = registerBotFmExclusiveAudioListener(() => {
    if (!enabled) return;
    enabled = false;
    onForcedMute?.();
  });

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
    playApprove(cascadeIndex = 0) {
      const freq =
        APPROVE_SCALE_HZ[Math.abs(cascadeIndex) % APPROVE_SCALE_HZ.length] ??
        523.25;
      playTone(freq, 0.11, "triangle", 0.045);
    },
    playDrop() {
      playTone(392, 0.08, "sine", 0.04);
    },
    playPickup() {
      playTone(520, 0.07, "triangle", 0.04);
      playTone(680, 0.08, "triangle", 0.035, 0.045);
    },
    playSwitch() {
      playTone(440, 0.06, "sine", 0.05);
      playTone(660, 0.1, "sine", 0.04, 0.05);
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
