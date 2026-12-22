import { useSyncExternalStore } from "react";

import type {
  BotFmAudioEngine,
  BotFmEarconKind,
  BotFmEngineStatus,
} from "./audio-engine";
import {
  notifyBotFmClaimedExclusiveAudio,
  registerBotFmExclusiveAudioPauser,
} from "./exclusive-audio-bus";

export type { BotFmEarconKind };

export type BotFmDjMode = "off" | "milestones_only" | "all_key_events";
export type BotFmAudioStatus =
  | "off"
  | "playing"
  | "suspended"
  | "muted"
  | "unsupported";

export type BotFmSignalKind = BotFmEarconKind | "milestone";

export interface BotFmEventNotice {
  readonly id: string;
  readonly kind: BotFmSignalKind;
  readonly label: string;
  readonly djText?: string;
  readonly timestampMs: number;
}

export interface BotFmState {
  readonly enabled: boolean;
  readonly muted: boolean;
  readonly ambientEnabled: boolean;
  readonly ambientVolume: number;
  readonly earconsEnabled: boolean;
  readonly djMode: BotFmDjMode;
  readonly djCooldownMs: number;
  readonly audioStatus: BotFmAudioStatus;
  readonly djSpeaking: boolean;
  readonly lastDjDropText: string | null;
  readonly lastDjSpokenAtMs: number;
  readonly lastEvent: BotFmEventNotice | null;
  readonly barDismissed: boolean;
  readonly hasActiveSession: boolean;
  readonly pausedForExclusiveAudio: boolean;
  readonly worldRadioActive: boolean;
  readonly worldRadioHasSession: boolean;
}

export interface BotFmActivitySignal {
  readonly kind: BotFmSignalKind;
  readonly summary: string;
  readonly actorName?: string;
  readonly roomName?: string;
  readonly locale?: string;
  readonly errorStreak?: number;
  readonly nowMs?: number;
}

interface DjSpeakResponsePayload {
  readonly text?: string;
  readonly audio_base64?: string;
  readonly skipped_reason?: string;
}

export const BOT_FM_DJ_COOLDOWN_MS = 90_000;
export const BOT_FM_PREVIEW_SUSPEND_DELAY_MS = 1_800;

const INITIAL_STATE: BotFmState = {
  enabled: false,
  muted: false,
  ambientEnabled: true,
  ambientVolume: 0.35,
  earconsEnabled: true,
  djMode: "milestones_only",
  djCooldownMs: BOT_FM_DJ_COOLDOWN_MS,
  audioStatus: "off",
  djSpeaking: false,
  lastDjDropText: null,
  lastDjSpokenAtMs: 0,
  lastEvent: null,
  barDismissed: false,
  hasActiveSession: false,
  pausedForExclusiveAudio: false,
  worldRadioActive: false,
  worldRadioHasSession: false,
};

export interface WorldRadioAudioBridge {
  readonly isPlaying: () => boolean;
  readonly isActiveSession: () => boolean;
  readonly isMuted?: () => boolean;
  readonly pauseForExclusiveAudio: () => boolean;
  readonly dismissMiniBar?: () => void;
  readonly resetSession: () => void;
  readonly setMuted: (muted: boolean) => void;
  readonly handleActivitySignal: (
    signal: BotFmActivitySignal,
  ) => Promise<boolean>;
}

let state: BotFmState = INITIAL_STATE;
const listeners = new Set<() => void>();
const exclusiveAudioPauseListeners = new Set<() => void>();
let worldRadioBridge: WorldRadioAudioBridge | null = null;
let worldRadioPlaying = false;

/**
 * Connects the lazy World Radio store to Bot FM's unified audio arbitration
 * without statically importing World Radio into initial or room-chat bundles.
 */
export function registerWorldRadioAudioBridge(
  bridge: WorldRadioAudioBridge | null,
): () => void {
  worldRadioBridge = bridge;
  if (bridge?.isMuted && !state.enabled) {
    const radioMuted = bridge.isMuted();
    if (state.muted !== radioMuted) {
      setState({ muted: radioMuted });
    }
  }
  return () => {
    if (worldRadioBridge === bridge) {
      worldRadioBridge = null;
      worldRadioPlaying = false;
      if (state.worldRadioActive || state.worldRadioHasSession) {
        setState({ worldRadioActive: false, worldRadioHasSession: false });
      } else {
        emit();
      }
    }
  };
}

/** Called by World Radio when its live stream starts, pauses, or ends so shared hooks stay synchronized. */
export function notifyWorldRadioPlaybackActive(
  active: boolean,
  options?: { readonly hasSession?: boolean },
): void {
  const nextHasSession = active
    ? (options?.hasSession ?? true)
    : (options?.hasSession ?? false);
  const nextBarDismissed = active ? false : state.barDismissed;
  if (
    worldRadioPlaying === active &&
    state.worldRadioActive === active &&
    state.worldRadioHasSession === nextHasSession &&
    state.barDismissed === nextBarDismissed
  ) {
    return;
  }
  worldRadioPlaying = active;
  setState({
    worldRadioActive: active,
    worldRadioHasSession: nextHasSession,
    ...(active ? { barDismissed: false } : {}),
  });
}

/** Mirrors mute toggles originating on the /radio stage or Desktop HUD back into Bot FM state. */
export function syncBotFmMutedFromWorldRadio(muted: boolean): void {
  if (state.muted === muted) return;
  if (engineInstance && state.enabled) {
    engineInstance.updateConfig({
      ambientEnabled: state.ambientEnabled,
      ambientVolume: state.ambientVolume,
      muted,
    });
  }
  const nextStatus = state.enabled
    ? mapAudioStatus(
        engineInstance?.getStatus() ?? "playing",
        state.enabled,
        muted,
      )
    : state.audioStatus;
  setState({ muted, audioStatus: nextStatus });
}

/** Triggers registered competing-audio pause listeners when World Radio claims audio focus. */
export function claimExclusiveAudioFocusForWorldRadio(): void {
  notifyExclusiveAudioPause();
}

export function isWorldRadioPlaybackActive(): boolean {
  return worldRadioPlaying;
}

type EngineLoader = () => Promise<{
  createBotFmAudioEngine(): BotFmAudioEngine;
}>;

let engineLoader: EngineLoader = () => import("./audio-engine");
let enginePromise: Promise<BotFmAudioEngine> | null = null;
let engineInstance: BotFmAudioEngine | null = null;
let engineActive = false;
let fetchOverride: typeof fetch | null = null;
let eventCounter = 0;
let sessionGen = 0;
let djDropGen = 0;
let pendingPreviewCount = 0;
let previewSuspendTimer: ReturnType<typeof setTimeout> | null = null;
let previewSuspendGen = 0;

function cancelPreviewSuspend(): void {
  previewSuspendGen += 1;
  if (previewSuspendTimer !== null) {
    clearTimeout(previewSuspendTimer);
    previewSuspendTimer = null;
  }
}

function emit() {
  for (const listener of listeners) listener();
}

function notifyExclusiveAudioPause(): void {
  notifyBotFmClaimedExclusiveAudio();
  for (const listener of exclusiveAudioPauseListeners) {
    try {
      listener();
    } catch {
      // Keep audio focus handoff resilient if a subscriber throws.
    }
  }
}

function setState(patch: Partial<BotFmState>) {
  state = { ...state, ...patch };
  emit();
}

function mapAudioStatus(
  engineStatus: BotFmEngineStatus,
  enabled: boolean,
  muted: boolean,
): BotFmAudioStatus {
  if (!enabled) return "off";
  if (engineStatus === "unsupported") return "unsupported";
  if (engineStatus === "suspended") return "suspended";
  if (muted) return "muted";
  return engineStatus === "playing" ? "playing" : "off";
}

async function loadAudioEngine(): Promise<BotFmAudioEngine> {
  if (engineInstance) return engineInstance;
  if (!enginePromise) {
    enginePromise = engineLoader()
      .then((mod) => {
        const created = mod.createBotFmAudioEngine();
        engineInstance = created;
        return created;
      })
      .catch((error: unknown) => {
        enginePromise = null;
        throw error;
      });
  }
  return await enginePromise;
}

function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 0.35;
  return Math.max(0, Math.min(1, volume));
}

function earconForSignal(kind: BotFmSignalKind): BotFmEarconKind {
  return kind === "milestone" ? "done" : kind;
}

function shouldSpeakDjDrop(
  signal: BotFmActivitySignal,
  current: BotFmState,
  nowMs: number,
): boolean {
  if (current.djMode === "off") return false;
  if (signal.kind === "needs_you") {
    // Needs You always bypasses the 90s cooldown guard.
    return true;
  }

  const eligibleForMode =
    current.djMode === "all_key_events"
      ? true
      : signal.kind === "milestone" ||
        signal.kind === "done" ||
        (signal.kind === "error" && (signal.errorStreak ?? 1) >= 2);
  if (!eligibleForMode) return false;

  if (
    current.lastDjSpokenAtMs > 0 &&
    nowMs - current.lastDjSpokenAtMs < current.djCooldownMs
  ) {
    return false;
  }
  return true;
}

async function requestDjDrop(
  signal: BotFmActivitySignal,
): Promise<DjSpeakResponsePayload | null> {
  const fetchImpl = fetchOverride ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;

  try {
    const response = await fetchImpl("/v1/voice-companion/dj/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        event_kind: signal.kind,
        summary: signal.summary,
        ...(signal.actorName ? { actor_name: signal.actorName } : {}),
        ...(signal.roomName ? { room_name: signal.roomName } : {}),
        ...(signal.locale ? { locale: signal.locale } : {}),
      }),
    });
    if (!response.ok) return null;
    const text = await response.text();
    if (!text.trim()) return null;
    return JSON.parse(text) as DjSpeakResponsePayload;
  } catch {
    return null;
  }
}

export function getBotFmState(): BotFmState {
  return state;
}

export function subscribeBotFm(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBotFmState(): BotFmState {
  return useSyncExternalStore(subscribeBotFm, getBotFmState, getBotFmState);
}

/**
 * Registers a callback invoked whenever the user explicitly starts or resumes
 * Bot FM so competing audio streams (such as Commute Briefing) pause cleanly.
 */
export function registerBotFmExclusiveAudioListener(
  listener: () => void,
): () => void {
  exclusiveAudioPauseListeners.add(listener);
  return () => {
    exclusiveAudioPauseListeners.delete(listener);
  };
}

export async function enableBotFm(): Promise<BotFmAudioStatus> {
  cancelPreviewSuspend();
  notifyExclusiveAudioPause();
  const mySessionGen = ++sessionGen;
  setState({
    enabled: true,
    muted: false,
    barDismissed: false,
    hasActiveSession: true,
    pausedForExclusiveAudio: false,
  });
  let engine: BotFmAudioEngine;
  try {
    engine = await loadAudioEngine();
  } catch {
    if (mySessionGen === sessionGen) {
      engineActive = false;
      setState({
        enabled: false,
        audioStatus: "off",
        hasActiveSession: false,
        djSpeaking: false,
      });
    }
    return "off";
  }
  if (!state.enabled || mySessionGen !== sessionGen) {
    // Superseded by a pause, disable, or newer enable: never call engine.stop()
    // because the shared engine may now belong to the newer active session.
    return "off";
  }
  const engineStatus = await engine.start({
    ambientEnabled: state.ambientEnabled,
    ambientVolume: state.ambientVolume,
    muted: state.muted,
  });
  if (!state.enabled || mySessionGen !== sessionGen) {
    return "off";
  }
  engineActive = engineStatus !== "off" && engineStatus !== "unsupported";
  const audioStatus = mapAudioStatus(engineStatus, state.enabled, state.muted);
  setState({ audioStatus });
  return audioStatus;
}

export function disableBotFm(): void {
  cancelPreviewSuspend();
  sessionGen += 1;
  djDropGen += 1;
  if (engineInstance) {
    engineInstance.stop();
  }
  engineActive = false;
  setState({
    enabled: false,
    audioStatus: "off",
    djSpeaking: false,
    pausedForExclusiveAudio: false,
  });
}

/**
 * Stops any active Bot FM engine, cancels pending preview timers, and clears
 * session-scoped notices so audio and state never leak across logout, unmount,
 * or tenant switches.
 */
export function resetBotFmSession(): void {
  cancelPreviewSuspend();
  sessionGen += 1;
  djDropGen += 1;
  const hadActiveEngine = engineActive;
  if (engineInstance) {
    engineInstance.stop();
  }
  worldRadioBridge?.resetSession();
  engineActive = false;
  if (state === INITIAL_STATE && !hadActiveEngine) {
    return;
  }
  state = INITIAL_STATE;
  emit();
}

/**
 * Yields audio focus to another foreground audio source (Commute Briefing
 * playback or Push-to-Talk microphone capture) by silencing ambient bed,
 * earcons, and DJ drops without surfacing the mini bar when Bot FM was idle.
 */
export function pauseBotFmForExclusiveAudio(): boolean {
  cancelPreviewSuspend();
  sessionGen += 1;
  djDropGen += 1;
  const pausedRadio = worldRadioBridge?.pauseForExclusiveAudio() ?? false;
  const wasEnabled = state.enabled;
  const hasPendingPreview = pendingPreviewCount > 0;
  if (
    !wasEnabled &&
    !engineActive &&
    !hasPendingPreview &&
    state.audioStatus === "off" &&
    !state.djSpeaking
  ) {
    return pausedRadio;
  }
  if (engineInstance) {
    engineInstance.stop();
  }
  engineActive = false;
  if (!wasEnabled && state.audioStatus === "off" && !state.djSpeaking) {
    return pausedRadio;
  }
  setState({
    enabled: false,
    audioStatus: "off",
    djSpeaking: false,
    ...(wasEnabled ? { pausedForExclusiveAudio: true } : {}),
  });
  return wasEnabled || pausedRadio;
}

export async function toggleBotFm(): Promise<void> {
  if (state.enabled) {
    disableBotFm();
    return;
  }
  await enableBotFm();
}

export async function resumeSuspendedBotFm(): Promise<BotFmAudioStatus> {
  if (!state.enabled) {
    return await enableBotFm();
  }
  cancelPreviewSuspend();
  notifyExclusiveAudioPause();
  const mySessionGen = ++sessionGen;
  setState({
    barDismissed: false,
    hasActiveSession: true,
    pausedForExclusiveAudio: false,
  });
  let engine: BotFmAudioEngine;
  try {
    engine = await loadAudioEngine();
  } catch {
    if (mySessionGen === sessionGen) {
      engineActive = false;
      setState({
        enabled: false,
        audioStatus: "off",
        hasActiveSession: false,
        djSpeaking: false,
      });
    }
    return "off";
  }
  if (!state.enabled || mySessionGen !== sessionGen) {
    return "off";
  }
  const engineStatus = await engine.resume();
  if (!state.enabled || mySessionGen !== sessionGen) {
    return "off";
  }
  engineActive = engineStatus !== "off" && engineStatus !== "unsupported";
  const audioStatus = mapAudioStatus(engineStatus, state.enabled, state.muted);
  setState({ audioStatus });
  return audioStatus;
}

export function toggleBotFmMute(): void {
  const currentMuted =
    (state.worldRadioActive || state.worldRadioHasSession) &&
    !state.enabled &&
    worldRadioBridge?.isMuted
      ? worldRadioBridge.isMuted()
      : state.muted;
  const nextMuted = !currentMuted;
  if (engineInstance && state.enabled) {
    engineInstance.updateConfig({
      ambientEnabled: state.ambientEnabled,
      ambientVolume: state.ambientVolume,
      muted: nextMuted,
    });
  }
  const nextStatus = state.enabled
    ? mapAudioStatus(
        engineInstance?.getStatus() ?? "playing",
        state.enabled,
        nextMuted,
      )
    : "off";
  setState({ muted: nextMuted, audioStatus: nextStatus });
  worldRadioBridge?.setMuted(nextMuted);
}

export function setBotFmAmbientEnabled(ambientEnabled: boolean): void {
  setState({ ambientEnabled });
  if (engineInstance && state.enabled) {
    engineInstance.updateConfig({
      ambientEnabled,
      ambientVolume: state.ambientVolume,
      muted: state.muted,
    });
  }
}

export function setBotFmAmbientVolume(volume: number): void {
  const ambientVolume = clampVolume(volume);
  setState({ ambientVolume });
  if (engineInstance && state.enabled) {
    engineInstance.updateConfig({
      ambientEnabled: state.ambientEnabled,
      ambientVolume,
      muted: state.muted,
    });
  }
}

export function setBotFmEarconsEnabled(earconsEnabled: boolean): void {
  setState({ earconsEnabled });
}

export function setBotFmDjMode(djMode: BotFmDjMode): void {
  setState({ djMode });
}

export function dismissBotFmBar(): void {
  cancelPreviewSuspend();
  sessionGen += 1;
  djDropGen += 1;
  if (state.enabled) {
    disableBotFm();
  } else if (engineInstance) {
    engineInstance.stop();
  }
  worldRadioBridge?.dismissMiniBar?.();
  worldRadioPlaying = false;
  engineActive = false;
  setState({
    barDismissed: true,
    hasActiveSession: false,
    worldRadioActive: false,
    worldRadioHasSession: false,
    audioStatus: "off",
    djSpeaking: false,
    pausedForExclusiveAudio: false,
  });
}

export async function previewBotFmEarcon(
  kind: BotFmEarconKind,
): Promise<BotFmEngineStatus> {
  const mySessionGen = sessionGen;
  pendingPreviewCount += 1;
  try {
    let engine: BotFmAudioEngine;
    try {
      engine = await loadAudioEngine();
    } catch {
      return "off";
    }
    if (mySessionGen !== sessionGen) return "off";
    if (!state.enabled) {
      engine.updateConfig({
        ambientEnabled: false,
        ambientVolume: state.ambientVolume,
        muted: false,
      });
    }
    const engineStatus = await engine.playEarcon(kind);
    if (mySessionGen !== sessionGen) {
      // Superseded while preview awaited AudioContext.resume(): never call
      // engine.stop() here because another session may already own the engine.
      return "off";
    }
    engineActive = engineStatus !== "off" && engineStatus !== "unsupported";
    if (state.enabled) {
      cancelPreviewSuspend();
      setState({
        audioStatus: mapAudioStatus(engineStatus, state.enabled, state.muted),
      });
    } else if (engineStatus === "suspended" || engineStatus === "unsupported") {
      cancelPreviewSuspend();
      setState({ audioStatus: engineStatus });
    } else if (engineStatus === "playing") {
      // Suspend the idle AudioContext automatically once the ~1.5s preview earcon completes.
      cancelPreviewSuspend();
      const myPreviewGen = previewSuspendGen;
      previewSuspendTimer = setTimeout(() => {
        previewSuspendTimer = null;
        if (
          myPreviewGen !== previewSuspendGen ||
          mySessionGen !== sessionGen ||
          state.enabled
        ) {
          return;
        }
        engineActive = false;
        if (engineInstance?.suspend) {
          void engineInstance.suspend();
        } else {
          engineInstance?.stop();
        }
      }, BOT_FM_PREVIEW_SUSPEND_DELAY_MS);
    }
    return engineStatus;
  } finally {
    pendingPreviewCount = Math.max(0, pendingPreviewCount - 1);
  }
}

export async function dispatchBotFmActivityEvent(
  signal: BotFmActivitySignal,
): Promise<void> {
  if (!state.enabled && worldRadioBridge?.isPlaying()) {
    const handled = await worldRadioBridge.handleActivitySignal(signal);
    if (handled) return;
  }
  if (!state.enabled) return;
  const mySessionGen = sessionGen;
  const nowMs = signal.nowMs ?? Date.now();
  eventCounter += 1;
  const notice: BotFmEventNotice = {
    id: `botfm_${nowMs}_${eventCounter}`,
    kind: signal.kind,
    label: signal.summary,
    timestampMs: nowMs,
  };
  setState({ lastEvent: notice });

  if (state.muted) return;

  let engine: BotFmAudioEngine;
  try {
    engine = await loadAudioEngine();
  } catch {
    return;
  }
  if (!state.enabled || state.muted || mySessionGen !== sessionGen) return;

  if (state.earconsEnabled) {
    const earconStatus = await engine.playEarcon(earconForSignal(signal.kind));
    if (!state.enabled || mySessionGen !== sessionGen) return;
    setState({
      audioStatus: mapAudioStatus(earconStatus, state.enabled, state.muted),
    });
    if (earconStatus === "suspended" || earconStatus === "unsupported") {
      return;
    }
  }

  if (!shouldSpeakDjDrop(signal, state, nowMs)) return;

  // Record cooldown timestamp before awaiting to avoid duplicate parallel drops.
  setState({ lastDjSpokenAtMs: nowMs });
  const drop = await requestDjDrop(signal);
  if (
    !drop ||
    drop.skipped_reason ||
    !state.enabled ||
    state.muted ||
    mySessionGen !== sessionGen
  ) {
    return;
  }

  const djText = drop.text?.trim() || signal.summary;
  setState({
    lastDjDropText: djText,
    lastEvent: { ...notice, djText },
  });

  if (!drop.audio_base64) return;

  const myDropGen = ++djDropGen;
  setState({ djSpeaking: true });
  try {
    await engine.playVoiceDrop(drop.audio_base64);
  } finally {
    if (myDropGen === djDropGen && mySessionGen === sessionGen) {
      setState({ djSpeaking: false });
    }
  }
}

/** Test hook to inject a mock lazy engine loader without static imports. */
export function setBotFmAudioEngineLoaderForTest(
  loader: EngineLoader | null,
): void {
  engineLoader = loader ?? (() => import("./audio-engine"));
}

/** Test hook to stub DJ drop HTTP fetch calls cleanly. */
export function setBotFmFetchForTest(fetchImpl: typeof fetch | null): void {
  fetchOverride = fetchImpl;
}

/** Resets in-memory Bot FM store and stops any active audio engine between tests. */
export function resetBotFmForTest(): void {
  cancelPreviewSuspend();
  if (engineInstance) {
    engineInstance.stop();
  }
  engineInstance = null;
  enginePromise = null;
  engineActive = false;
  pendingPreviewCount = 0;
  engineLoader = () => import("./audio-engine");
  fetchOverride = null;
  eventCounter = 0;
  sessionGen = 0;
  djDropGen = 0;
  exclusiveAudioPauseListeners.clear();
  worldRadioBridge = null;
  worldRadioPlaying = false;
  state = INITIAL_STATE;
  registerBotFmExclusiveAudioPauser(pauseBotFmForExclusiveAudio);
  emit();
}

registerBotFmExclusiveAudioPauser(pauseBotFmForExclusiveAudio);
