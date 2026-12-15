// Procedural Web Audio API ambient soundscape and micro-interaction SFX.
// Zero external audio assets; unlocks lazily on first user gesture and disposes cleanly.

import type { WrappedStageId } from "./wrapped-model";

const STAGE_CHORDS: Readonly<Record<WrappedStageId, readonly number[]>> = {
  intro: [146.83, 220.0, 293.66], // D3 - A3 - D4 warm obsidian fifth
  rhythm: [146.83, 220.0, 329.63, 440.0], // Dsus2 crimson glow
  crew: [164.81, 246.94, 369.99, 493.88], // Eadd9 orchid lift
  local: [174.61, 261.63, 392.0, 523.25], // Fadd9 emerald vault resonance
  wallpaper: [196.0, 293.66, 440.0, 587.33], // Gsus2 crystalline hover
  summary: [146.83, 220.0, 293.66, 369.99, 440.0], // Dmaj9 luminous resolution
};

const STAGE_FILTER_HZ: Readonly<Record<WrappedStageId, number>> = {
  intro: 460,
  rhythm: 620,
  crew: 760,
  local: 680,
  wallpaper: 960,
  summary: 720,
};

interface PadVoice {
  readonly osc: OscillatorNode;
  readonly gain: GainNode;
}

interface WindowWithWebkitAudio extends Window {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
}

export class WrappedAudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private padGain: GainNode | null = null;
  private padFilter: BiquadFilterNode | null = null;
  private padOscs: PadVoice[] = [];
  private muted: boolean;
  private currentStage: WrappedStageId = "intro";
  private disposed = false;

  constructor(initialMuted = false) {
    this.muted = initialMuted;
  }

  private ensureContext(): boolean {
    if (this.disposed || typeof window === "undefined") return false;
    if (this.ctx) {
      if (this.ctx.state === "suspended") {
        void this.ctx.resume().catch(() => {});
      }
      return true;
    }
    const win = window as WindowWithWebkitAudio;
    const AudioCtx = win.AudioContext ?? win.webkitAudioContext;
    if (!AudioCtx) return false;

    try {
      const ctx = new AudioCtx();
      this.ctx = ctx;
      this.master = ctx.createGain();
      this.master.gain.value = this.muted ? 0.0001 : 0.8;
      this.master.connect(ctx.destination);

      this.padFilter = ctx.createBiquadFilter();
      this.padFilter.type = "lowpass";
      this.padFilter.frequency.value = STAGE_FILTER_HZ[this.currentStage];
      this.padFilter.Q.value = 1.2;

      this.padGain = ctx.createGain();
      this.padGain.gain.value = 0.0001;
      this.padFilter.connect(this.padGain);
      this.padGain.connect(this.master);

      this.buildPad();
      return true;
    } catch {
      return false;
    }
  }

  private buildPad(): void {
    if (!this.ctx || !this.padFilter || !this.padGain) return;
    const now = this.ctx.currentTime;
    const freqs = STAGE_CHORDS[this.currentStage];
    this.padOscs = [];
    for (let i = 0; i < 5; i++) {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = i % 2 === 0 ? "sine" : "triangle";
      const freq = freqs[i % freqs.length]!;
      osc.frequency.setValueAtTime(freq * (i >= freqs.length ? 0.5 : 1), now);
      osc.detune.setValueAtTime((i - 2) * 3.6, now);
      gain.gain.value = i < 2 ? 0.05 : 0.025;
      osc.connect(gain);
      gain.connect(this.padFilter);
      osc.start(now);
      this.padOscs.push({ osc, gain });
    }
    this.padGain.gain.exponentialRampToValueAtTime(0.38, now + 1.8);
  }

  setStage(stage: WrappedStageId): void {
    this.currentStage = stage;
    if (!this.ctx || !this.padFilter || this.padOscs.length === 0) return;
    const now = this.ctx.currentTime;
    const chord = STAGE_CHORDS[stage];
    this.padFilter.frequency.cancelScheduledValues(now);
    this.padFilter.frequency.setTargetAtTime(STAGE_FILTER_HZ[stage], now, 0.55);

    this.padOscs.forEach((voice, i) => {
      const target = chord[i % chord.length]! * (i >= chord.length ? 0.5 : 1);
      voice.osc.frequency.cancelScheduledValues(now);
      voice.osc.frequency.setTargetAtTime(target, now, 0.45);
    });
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (!this.ctx || !this.master) return;
    const now = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setTargetAtTime(this.muted ? 0.0001 : 0.8, now, 0.08);
  }

  playEnter(): void {
    if (!this.ensureContext() || !this.ctx || !this.master || this.muted)
      return;
    const now = this.ctx.currentTime;
    const sub = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    sub.type = "sine";
    sub.frequency.setValueAtTime(110, now);
    sub.frequency.exponentialRampToValueAtTime(55, now + 0.65);
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.14, now + 0.04);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.72);
    sub.connect(g);
    g.connect(this.master);
    sub.start(now);
    sub.stop(now + 0.75);

    const chime = this.ctx.createOscillator();
    const cg = this.ctx.createGain();
    chime.type = "triangle";
    chime.frequency.setValueAtTime(587.33, now + 0.05);
    chime.frequency.exponentialRampToValueAtTime(880, now + 0.35);
    cg.gain.setValueAtTime(0.0001, now + 0.05);
    cg.gain.linearRampToValueAtTime(0.042, now + 0.11);
    cg.gain.exponentialRampToValueAtTime(0.0001, now + 0.75);
    chime.connect(cg);
    cg.connect(this.master);
    chime.start(now + 0.05);
    chime.stop(now + 0.8);
  }

  playStep(direction = 1): void {
    if (!this.ensureContext() || !this.ctx || !this.master || this.muted)
      return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "sine";
    const startFreq = direction >= 0 ? 320 : 420;
    const endFreq = direction >= 0 ? 480 : 280;
    osc.frequency.setValueAtTime(startFreq, now);
    osc.frequency.exponentialRampToValueAtTime(endFreq, now + 0.16);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.05, now + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    osc.connect(g);
    g.connect(this.master);
    osc.start(now);
    osc.stop(now + 0.24);
  }

  playTick(freq = 560): void {
    if (!this.ctx || !this.master || this.muted) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(freq, now);
    osc.frequency.exponentialRampToValueAtTime(freq * 0.72, now + 0.055);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.03, now + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.065);
    osc.connect(g);
    g.connect(this.master);
    osc.start(now);
    osc.stop(now + 0.07);
  }

  playOrbPulse(stepIndex = 0): void {
    if (!this.ctx || !this.master || this.muted) return;
    const notes = [392.0, 440.0, 493.88, 587.33, 659.25, 783.99];
    const freq = notes[stepIndex % notes.length]!;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, now);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.034, now + 0.025);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
    osc.connect(g);
    g.connect(this.master);
    osc.start(now);
    osc.stop(now + 0.36);
  }

  playReveal(): void {
    if (!this.ctx || !this.master || this.muted) return;
    const now = this.ctx.currentTime;
    const ctx = this.ctx;
    const master = this.master;
    [293.66, 440.0, 587.33, 739.99].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.055);
      g.gain.setValueAtTime(0.0001, now + idx * 0.055);
      g.gain.linearRampToValueAtTime(0.038, now + idx * 0.055 + 0.08);
      g.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.055 + 1.25);
      osc.connect(g);
      g.connect(master);
      osc.start(now + idx * 0.055);
      osc.stop(now + idx * 0.055 + 1.3);
    });
  }

  playShutter(): void {
    if (!this.ensureContext() || !this.ctx || !this.master || this.muted)
      return;
    const now = this.ctx.currentTime;
    const bufferSize = Math.floor(this.ctx.sampleRate * 0.045);
    const buffer = this.ctx.createBuffer(1, bufferSize, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (bufferSize * 0.22));
    }
    const noise = this.ctx.createBufferSource();
    noise.buffer = buffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = 1800;
    const g = this.ctx.createGain();
    g.gain.value = 0.075;
    noise.connect(filter);
    filter.connect(g);
    g.connect(this.master);
    noise.start(now);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const voice of this.padOscs) {
      try {
        voice.osc.stop();
        voice.osc.disconnect();
      } catch {
        // Ignore already stopped oscillators.
      }
    }
    this.padOscs = [];
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.master = null;
    this.padGain = null;
    this.padFilter = null;
  }
}
