import {
  pauseBotFmForExclusiveAudio,
  registerBotFmExclusiveAudioListener,
} from "@/features/bot-fm/store";

/**
 * Optional, muted-by-default Web Audio soundscape for online 10-second
 * timelapse replay: gentle soft clock ticks during Act 1-2 and a warm acoustic
 * major-9th dawn chord entering Act 3. Strictly participates in Bot FM's
 * exclusive audio arbitration so playback never overlaps Bot FM or Commute
 * Briefing. Exported GIFs remain silent.
 */
export interface TimelapseSoundController {
  readonly dispose: () => void;
  readonly playDawnChord: () => void;
  readonly playTick: () => void;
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

export function createTimelapseSoundController(
  onForcedMute?: () => void,
): TimelapseSoundController {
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
    playDawnChord() {
      const audio = ensureContext();
      if (!audio) return;
      const now = audio.currentTime;
      // Warm Fmaj9 sunrise voicing (F4, A4, C5, E5, G5)
      const freqs = [349.23, 440, 523.25, 659.25, 783.99];
      freqs.forEach((freq, idx) => {
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, now + idx * 0.045);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.045);
        gain.gain.exponentialRampToValueAtTime(0.032, now + idx * 0.045 + 0.14);
        gain.gain.exponentialRampToValueAtTime(
          0.0001,
          now + idx * 0.045 + 1.35,
        );
        osc.connect(gain);
        gain.connect(audio.destination);
        osc.start(now + idx * 0.045);
        osc.stop(now + idx * 0.045 + 1.4);
      });
    },
    playTick() {
      const audio = ensureContext();
      if (!audio) return;
      const now = audio.currentTime;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(920, now);
      osc.frequency.exponentialRampToValueAtTime(520, now + 0.025);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.02, now + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.038);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(now);
      osc.stop(now + 0.045);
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
