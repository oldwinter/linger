import { useSyncExternalStore } from "react";

import { publishWorldRadioAtmosphereStation } from "@/app/live-atmosphere";

import {
  claimExclusiveAudioFocusForWorldRadio,
  disableBotFm,
  enableBotFm,
  getBotFmState,
  notifyWorldRadioPlaybackActive,
  registerWorldRadioAudioBridge,
  syncBotFmMutedFromWorldRadio,
  type BotFmActivitySignal,
} from "@/features/bot-fm/store";
import {
  buildWorldRadioStreamUrl,
  fetchWorldRadioHealth,
  fetchWorldRadioWeather,
  observeWorldRadioDirectStream,
  probeWorldRadioStream,
  requestBotFmDjWhisper,
  requestWorldRadioTtsWhisper,
  subscribeWorldRadioIcyEvents,
  translateWorldRadioRecent,
  type WorldRadioBridgeConfig,
} from "@/features/teamhub/world-radio-client";
import { getLanguage, translate } from "@/i18n/language";

import {
  buildAiTuneChips,
  isAiTuneFilterEmpty,
  removeAiTuneChip,
  runAiTuneQuery,
} from "./ai-tuner";
import {
  FALLBACK_SEED_STATIONS,
  WORLD_RADIO_ATTRIBUTION,
  isPublicRadioDirectoryEnabled,
  loadWorldRadioCatalog,
  parseCustomStationPlaylist,
} from "./catalog";
import {
  getWorldRadioDaemonBridge,
  hasDesktopWorldRadioBridge,
  notifyDesktopWorldRadioBreakRecall,
  subscribeDesktopWorldRadioCommands,
  subscribeDesktopWorldRadioPowerEvents,
} from "./desktop-bridge";
import { findNearestStation } from "./geo-math";
import {
  createSessionUuid,
  filterWorldRadioStations,
  findAiTuneCityOrNameMatches,
  formatDesktopRecallReason,
  isHttpsPage,
  isOfflineBrowser,
  mergedStationsList,
  syncWorldRadioDesktopSnapshot,
  syncWorldRadioMediaSession,
} from "./store-helpers";

export { filterWorldRadioStations };
import type {
  WorldRadioAiTuneChip,
  WorldRadioAutoRoamMinutes,
  WorldRadioBreakState,
  WorldRadioErrorCode,
  WorldRadioGlobeThemePreference,
  WorldRadioLanguageFilterMode,
  WorldRadioPersistedPreferences,
  WorldRadioSourceMode,
  WorldRadioState,
  WorldRadioStation,
  WorldRadioTranslationResult,
} from "./types";
import { worldRadioMessages } from "./world-radio.messages";
import {
  createWorldRadioAudioEngine,
  type WorldRadioAudioEngine,
} from "./world-radio-audio-engine";
import {
  MAX_CUSTOM_STATIONS,
  MAX_FAVORITE_STATIONS,
  createDefaultWorldRadioPreferences,
  readWorldRadioPreferences,
  writeWorldRadioPreferences,
} from "./world-radio-storage";

export type { WorldRadioErrorCode, WorldRadioState };

const MAX_FAILOVER_ATTEMPTS = 5;
const STREAM_PROBE_TIMEOUT_MS = 3_000;
const WEATHER_CACHE_TTL_MS = 20 * 60 * 1_000;
const INITIAL_BREAK_STATE: WorldRadioBreakState = {
  active: false,
  durationMinutes: 5,
  endsAtMs: null,
  recallOnAgentReady: false,
  watchingRoomIds: [],
  recalled: false,
  recallReason: null,
  recallRoomId: null,
};

function createInitialState(): WorldRadioState {
  const defaults = createDefaultWorldRadioPreferences(getLanguage());
  const publicEnabled = isPublicRadioDirectoryEnabled();
  const initialStations = publicEnabled ? FALLBACK_SEED_STATIONS : [];
  return {
    accountId: undefined,
    labEnabled: false,
    publicDirectoryEnabled: publicEnabled,
    catalogLoaded: false,
    catalogLoading: false,
    catalogAttribution: publicEnabled ? WORLD_RADIO_ATTRIBUTION : "",
    catalogCountryCount: new Set(initialStations.map((s) => s.countryCode))
      .size,
    stations: initialStations,
    currentStation: initialStations[0] ?? null,
    sourceMode: defaults.sourceMode,
    playbackStatus: "off",
    muted: false,
    volume: 0.72,
    icyTitle: null,
    streamBitrateKbps: null,
    streamBytesDown: 0,
    daemonBridgeAvailable: false,
    daemonHasLocalAsr: false,
    daemonHasLocalTts: false,
    airGapped: false,
    errorCode: null,
    hasActiveSession: false,
    popoverOpen: false,
    globeTheme: defaults.globeTheme,
    languageFilterMode: defaults.languageFilterMode,
    skipKnownLanguages: defaults.skipKnownLanguages,
    learnLanguages: defaults.learnLanguages,
    countryLock: defaults.countryLock,
    autoRoamMinutes: defaults.autoRoamMinutes,
    weatherEnabled: defaults.weatherEnabled,
    weatherByStationId: {},
    duckFactor: defaults.duckFactor,
    favorites: defaults.favorites,
    customStations: defaults.customStations,
    exploredCountries: defaults.exploredCountries,
    totalMinutes: defaults.totalMinutes,
    aiTunePrompt: "",
    aiTuneFilter: {},
    aiTuneChips: [],
    aiTuneBusy: false,
    translationBusy: false,
    lastTranslation: null,
    breakState: INITIAL_BREAK_STATE,
    whisperActive: false,
    lastWhisperText: null,
    lastDesktopCommand: null,
  };
}

let state: WorldRadioState = createInitialState();
const listeners = new Set<() => void>();

let engineFactory: () => WorldRadioAudioEngine = () =>
  createWorldRadioAudioEngine({
    onStatusChange: (nextStatus) => {
      setState({ playbackStatus: nextStatus });
      notifyWorldRadioPlaybackActive(nextStatus === "playing", {
        hasSession: state.hasActiveSession,
      });
      syncMediaSession();
      syncDesktopState();
    },
  });
let audioEngine: WorldRadioAudioEngine | null = null;
let daemonBridge: WorldRadioBridgeConfig | null = null;
let bridgeChecked = false;
let activeSessionId: string | null = null;
let unsubscribeIcy: (() => void) | null = null;
let stopDirectObservation: (() => void) | null = null;
let autoRoamTimer: ReturnType<typeof setInterval> | null = null;
let listeningMinuteTimer: ReturnType<typeof setInterval> | null = null;
let desktopClockTimer: ReturnType<typeof setTimeout> | undefined;
let breakCountdownTimer: ReturnType<typeof setTimeout> | null = null;
let tuneGen = 0;
let pendingTuneStarts = 0;
let aiTuneGen = 0;
let pendingAiTuneCount = 0;
let aiTuneAbort: AbortController | null = null;
let translationSeq = 0;
let voiceDropGen = 0;
let voiceDropAbort: AbortController | null = null;
let focusYielded = false;
let recentStationIds: string[] = [];
let desktopUnsubscribes: (() => void)[] = [];
let openStageCommandHandler: ((breakMinutes?: number) => void) | undefined;
let deviceChangeAttached = false;
let lastAudioOutputCount: number | null = null;
let botFmBridgeRegistered = false;

function emit(): void {
  for (const listener of listeners) listener();
}

function syncAtmosphereStation(nextState: WorldRadioState): void {
  if (
    nextState.sourceMode === "world-radio" &&
    nextState.playbackStatus === "playing" &&
    nextState.currentStation
  ) {
    publishWorldRadioAtmosphereStation({
      city: nextState.currentStation.city,
      countryCode: nextState.currentStation.countryCode,
      lat: nextState.currentStation.lat,
      lon: nextState.currentStation.lon,
    });
  } else {
    publishWorldRadioAtmosphereStation(null);
  }
}

function setState(patch: Partial<WorldRadioState>): void {
  state = { ...state, ...patch };
  syncAtmosphereStation(state);
  emit();
}

function persistPreferences(): void {
  const snapshot: WorldRadioPersistedPreferences = {
    version: 1,
    sourceMode: state.sourceMode,
    globeTheme: state.globeTheme,
    languageFilterMode: state.languageFilterMode,
    skipKnownLanguages: state.skipKnownLanguages,
    learnLanguages: state.learnLanguages,
    countryLock: state.countryLock,
    autoRoamMinutes: state.autoRoamMinutes,
    weatherEnabled: state.weatherEnabled,
    duckFactor: state.duckFactor,
    favorites: state.favorites,
    customStations: state.customStations,
    exploredCountries: state.exploredCountries,
    totalMinutes: state.totalMinutes,
    lastStationId: state.currentStation?.id ?? null,
  };
  writeWorldRadioPreferences(state.accountId, snapshot);
}

function getEngine(): WorldRadioAudioEngine {
  if (!audioEngine) {
    audioEngine = engineFactory();
    audioEngine.setVolume(state.volume);
    audioEngine.setMuted(state.muted);
    audioEngine.setDuckFactor(state.duckFactor);
  }
  return audioEngine;
}

function invalidatePendingAudioWork(options: {
  readonly yieldFocus: boolean;
}): void {
  if (options.yieldFocus) {
    focusYielded = true;
  }
  tuneGen += 1;
  aiTuneGen += 1;
  voiceDropGen += 1;
  translationSeq += 1;
  aiTuneAbort?.abort();
  aiTuneAbort = null;
  voiceDropAbort?.abort();
  voiceDropAbort = null;
  audioEngine?.cancelVoiceDrop?.();
}

function ensureBotFmBridgeRegistered(): void {
  if (botFmBridgeRegistered) return;
  botFmBridgeRegistered = true;
  registerWorldRadioAudioBridge({
    isPlaying: () => state.playbackStatus === "playing",
    isActiveSession: () => state.hasActiveSession,
    isMuted: () => state.muted,
    pauseForExclusiveAudio: () => {
      const activeOrStarting =
        state.playbackStatus === "playing" ||
        state.playbackStatus === "buffering" ||
        pendingTuneStarts > 0 ||
        pendingAiTuneCount > 0 ||
        state.whisperActive;
      // Invalidate ALL async audio generations (tuning, AI tuning, DJ
      // whispers/voice drops, and 15s translations) and mark focus yielded so
      // no late callback can resume AudioContext, reclaim focus, or strand busy state.
      invalidatePendingAudioWork({ yieldFocus: true });
      if (state.aiTuneBusy || state.whisperActive || state.translationBusy) {
        setState({
          ...(state.aiTuneBusy ? { aiTuneBusy: false } : {}),
          ...(state.whisperActive ? { whisperActive: false } : {}),
          ...(state.translationBusy ? { translationBusy: false } : {}),
        });
      }
      if (!activeOrStarting) {
        return false;
      }
      pauseWorldRadioSync();
      return true;
    },
    dismissMiniBar: () => {
      dismissWorldRadioMiniBar();
    },
    resetSession: () => {
      resetWorldRadioSession();
    },
    setMuted: (muted) => {
      if (state.muted !== muted) {
        setWorldRadioMuted(muted);
      }
    },
    handleActivitySignal: async (signal: BotFmActivitySignal) => {
      return await handleWorldRadioAgentWhisper(signal);
    },
  });
}

function clearStreamObservers(): void {
  if (unsubscribeIcy) {
    unsubscribeIcy();
    unsubscribeIcy = null;
  }
  if (stopDirectObservation) {
    stopDirectObservation();
    stopDirectObservation = null;
  }
  activeSessionId = null;
}

function clearTimers(): void {
  if (autoRoamTimer !== null) {
    clearInterval(autoRoamTimer);
    autoRoamTimer = null;
  }
  if (listeningMinuteTimer !== null) {
    clearInterval(listeningMinuteTimer);
    listeningMinuteTimer = null;
  }
  if (breakCountdownTimer !== null) {
    clearTimeout(breakCountdownTimer);
    breakCountdownTimer = null;
  }
}

function scheduleAutoRoam(): void {
  if (autoRoamTimer !== null) {
    clearInterval(autoRoamTimer);
    autoRoamTimer = null;
  }
  if (
    state.autoRoamMinutes <= 0 ||
    state.playbackStatus !== "playing" ||
    state.sourceMode !== "world-radio"
  ) {
    return;
  }
  autoRoamTimer = setInterval(() => {
    if (
      state.playbackStatus === "playing" &&
      state.sourceMode === "world-radio"
    ) {
      void roamNextWorldRadioStation({ playStatic: true });
    }
  }, state.autoRoamMinutes * 60_000);
}

function scheduleListeningMinutes(): void {
  if (listeningMinuteTimer !== null) {
    clearInterval(listeningMinuteTimer);
    listeningMinuteTimer = null;
  }
  if (state.playbackStatus !== "playing") return;
  listeningMinuteTimer = setInterval(() => {
    if (state.playbackStatus === "playing") {
      setState({ totalMinutes: state.totalMinutes + 1 });
      persistPreferences();
    }
  }, 60_000);
}

async function refreshAudioOutputCount(): Promise<number | null> {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.mediaDevices?.enumerateDevices !== "function"
  ) {
    return null;
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "audiooutput").length;
  } catch {
    return null;
  }
}

function handleDeviceChange(): void {
  void refreshAudioOutputCount().then((nextCount) => {
    if (nextCount === null) return;
    const prev = lastAudioOutputCount;
    lastAudioOutputCount = nextCount;
    if (
      prev !== null &&
      nextCount < prev &&
      state.playbackStatus === "playing"
    ) {
      pauseWorldRadio();
    }
  });
}

function attachDeviceChangeListener(): void {
  if (
    deviceChangeAttached ||
    typeof navigator === "undefined" ||
    typeof navigator.mediaDevices?.addEventListener !== "function"
  ) {
    return;
  }
  deviceChangeAttached = true;
  void refreshAudioOutputCount().then((count) => {
    lastAudioOutputCount = count;
  });
  navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);
}

function detachDeviceChangeListener(): void {
  if (
    !deviceChangeAttached ||
    typeof navigator === "undefined" ||
    typeof navigator.mediaDevices?.removeEventListener !== "function"
  ) {
    return;
  }
  deviceChangeAttached = false;
  lastAudioOutputCount = null;
  navigator.mediaDevices.removeEventListener(
    "devicechange",
    handleDeviceChange,
  );
}

function syncMediaSession(): void {
  syncWorldRadioMediaSession(state, {
    onPlay: () => {
      void toggleWorldRadioPlayback();
    },
    onPause: () => {
      pauseWorldRadio();
    },
    onNext: () => {
      void roamNextWorldRadioStation({ playStatic: true });
    },
  });
}

function syncDesktopState(): void {
  // A quiet stream can go hours without an ICY update. Refresh the HUD on
  // wall-clock minutes, independently of elapsed listening time.
  clearTimeout(desktopClockTimer);
  if (
    state.labEnabled &&
    state.currentStation &&
    hasDesktopWorldRadioBridge() &&
    (state.playbackStatus === "playing" ||
      state.playbackStatus === "buffering" ||
      state.breakState.recalled)
  ) {
    desktopClockTimer = setTimeout(
      syncDesktopState,
      60_000 - (Date.now() % 60_000),
    );
  }
  syncWorldRadioDesktopSnapshot(state);
}

async function resolveDaemonBridge(
  force = false,
): Promise<WorldRadioBridgeConfig | null> {
  if (bridgeChecked && !force) return daemonBridge;
  bridgeChecked = true;
  const bridge = await getWorldRadioDaemonBridge();
  daemonBridge = bridge;
  if (!bridge) {
    setState({
      daemonBridgeAvailable: false,
      daemonHasLocalAsr: false,
      daemonHasLocalTts: false,
      airGapped: isOfflineBrowser(),
    });
    return null;
  }
  const health = await fetchWorldRadioHealth(bridge);
  setState({
    daemonBridgeAvailable: Boolean(health?.ok),
    daemonHasLocalAsr: Boolean(health?.hasLocalAsr),
    daemonHasLocalTts: Boolean(health?.hasLocalTts),
    airGapped:
      Boolean(bridge.airGapped) ||
      Boolean(health?.airGapped) ||
      isOfflineBrowser(),
  });
  return health?.ok ? bridge : null;
}

function pickNextStationFromPool(
  pool: readonly WorldRadioStation[],
  excludeIds: ReadonlySet<string>,
): WorldRadioStation | null {
  if (pool.length === 0) return null;
  const fresh = pool.filter((s) => !excludeIds.has(s.id));
  const candidates = fresh.length > 0 ? fresh : pool;
  // Prefer a different country when not locked, for authentic world roaming.
  const currentCc = state.currentStation?.countryCode;
  const crossCountry =
    !state.countryLock && currentCc
      ? candidates.filter((s) => s.countryCode !== currentCc)
      : candidates;
  const finalPool = crossCountry.length > 0 ? crossCountry : candidates;
  const idx = Math.floor(Math.random() * finalPool.length);
  return finalPool[idx] ?? null;
}

function recordExploredCountry(countryCode: string): void {
  const cc = countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/u.test(cc) || cc === "XX") return;
  if (state.exploredCountries.includes(cc)) return;
  setState({ exploredCountries: [...state.exploredCountries, cc] });
  persistPreferences();
}

async function maybeFetchWeatherForStation(
  station: WorldRadioStation,
): Promise<void> {
  if (!state.weatherEnabled || state.airGapped || isOfflineBrowser()) return;
  if (station.lat === 0 && station.lon === 0) return;
  const cached = state.weatherByStationId[station.id];
  if (cached && Date.now() - cached.fetchedAtMs < WEATHER_CACHE_TTL_MS) {
    return;
  }
  const weather = await fetchWorldRadioWeather(station.lat, station.lon);
  if (!weather) return;
  setState({
    weatherByStationId: {
      ...state.weatherByStationId,
      [station.id]: weather,
    },
  });
  syncDesktopState();
}

async function handleWorldRadioAgentWhisper(
  signal: BotFmActivitySignal,
): Promise<boolean> {
  if (focusYielded || state.playbackStatus !== "playing" || state.muted) {
    return false;
  }
  const botFm = getBotFmState();
  const isPriority =
    signal.kind === "needs_you" ||
    signal.kind === "milestone" ||
    signal.kind === "done";
  if (!isPriority && botFm.djMode !== "all_key_events") return false;

  const myDropGen = ++voiceDropGen;
  const myTuneGen = tuneGen;
  voiceDropAbort?.abort();
  const dropAbort = new AbortController();
  voiceDropAbort = dropAbort;

  const isDropCurrent = () =>
    myDropGen === voiceDropGen &&
    myTuneGen === tuneGen &&
    !focusYielded &&
    !dropAbort.signal.aborted &&
    state.playbackStatus === "playing" &&
    !state.muted;

  const engine = getEngine();
  setState({ whisperActive: true, lastWhisperText: signal.summary });

  try {
    let audioBase64: string | undefined;
    const bridge = await resolveDaemonBridge();
    if (!isDropCurrent()) return false;
    if (bridge && state.daemonHasLocalTts && botFm.djMode !== "off") {
      const whisper = await requestWorldRadioTtsWhisper(
        bridge,
        {
          text: signal.summary,
          language: signal.locale ?? getLanguage(),
          speed: 1.0,
        },
        dropAbort.signal,
      );
      if (!isDropCurrent()) return false;
      audioBase64 = whisper?.audio_base64;
    }

    if (!audioBase64 && botFm.djMode !== "off") {
      const dj = await requestBotFmDjWhisper(
        {
          event_kind: signal.kind,
          summary: signal.summary,
          actor_name: signal.actorName,
          room_name: signal.roomName,
          locale: signal.locale ?? getLanguage(),
        },
        dropAbort.signal,
      );
      if (!isDropCurrent()) return false;
      if (!dj?.skipped_reason) {
        audioBase64 = dj?.audio_base64;
      }
    }

    if (!isDropCurrent()) return false;
    if (audioBase64) {
      return await engine.playVoiceDrop(audioBase64, state.duckFactor);
    } else if (botFm.earconsEnabled) {
      engine.duck(state.duckFactor);
      engine.playCalmChime();
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          dropAbort.signal.removeEventListener("abort", onAbort);
          resolve();
        }, 900);
        dropAbort.signal.addEventListener("abort", onAbort, { once: true });
      });
      engine.unduck();
      return isDropCurrent();
    }
    return true;
  } finally {
    if (voiceDropAbort === dropAbort) voiceDropAbort = null;
    if (myDropGen === voiceDropGen && state.whisperActive) {
      setState({ whisperActive: false });
    }
  }
}

export function getWorldRadioState(): WorldRadioState {
  return state;
}

export function subscribeWorldRadio(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useWorldRadioState(): WorldRadioState {
  return useSyncExternalStore(
    subscribeWorldRadio,
    getWorldRadioState,
    getWorldRadioState,
  );
}

/** Loads account-scoped preferences and registers Desktop IPC / Bot FM hooks. */
export function initWorldRadioSession(options: {
  readonly accountId?: string;
  readonly labEnabled: boolean;
  readonly onOpenStageCommand?: (breakMinutes?: number) => void;
}): void {
  ensureBotFmBridgeRegistered();
  const prefs = readWorldRadioPreferences(options.accountId, getLanguage());
  const publicEnabled = isPublicRadioDirectoryEnabled();
  const basePublic = state.catalogLoaded
    ? state.stations.filter((s) => !s.custom)
    : publicEnabled
      ? FALLBACK_SEED_STATIONS
      : [];
  const merged = mergedStationsList(basePublic, prefs.customStations);
  const restoredStation =
    (prefs.lastStationId
      ? merged.find((s) => s.id === prefs.lastStationId)
      : null) ??
    merged[0] ??
    null;

  setState({
    accountId: options.accountId,
    labEnabled: options.labEnabled,
    publicDirectoryEnabled: publicEnabled,
    sourceMode: prefs.sourceMode,
    globeTheme: prefs.globeTheme,
    languageFilterMode: prefs.languageFilterMode,
    skipKnownLanguages: prefs.skipKnownLanguages,
    learnLanguages: prefs.learnLanguages,
    countryLock: prefs.countryLock,
    autoRoamMinutes: prefs.autoRoamMinutes,
    weatherEnabled: prefs.weatherEnabled,
    duckFactor: prefs.duckFactor,
    favorites: prefs.favorites,
    customStations: prefs.customStations,
    exploredCountries: prefs.exploredCountries,
    totalMinutes: prefs.totalMinutes,
    stations: merged,
    currentStation: state.currentStation ?? restoredStation,
  });

  if (options.onOpenStageCommand) {
    openStageCommandHandler = options.onOpenStageCommand;
  }

  if (desktopUnsubscribes.length === 0 && options.labEnabled) {
    desktopUnsubscribes.push(
      subscribeDesktopWorldRadioPowerEvents((event) => {
        if (event === "suspend" || event === "lock") {
          pauseWorldRadioSync();
        }
      }),
    );
    desktopUnsubscribes.push(
      subscribeDesktopWorldRadioCommands((command) => {
        setState({ lastDesktopCommand: command });
        switch (command.action) {
          case "toggle":
            void toggleWorldRadioPlayback();
            break;
          case "next":
            void roamNextWorldRadioStation({ playStatic: true });
            break;
          case "mute":
            setWorldRadioMuted(!state.muted);
            break;
          case "open_stage":
            openStageCommandHandler?.(command.breakMinutes);
            break;
          case "break_recall":
            void triggerWorldRadioBreakRecall(
              command.reason ?? "agent_completed",
              command.roomId ?? null,
            );
            break;
          case "dismiss_recall":
            stopWorldRadioBreak();
            break;
        }
      }),
    );
  }
  syncDesktopState();
}

export async function ensureWorldRadioCatalogLoaded(): Promise<void> {
  if (state.catalogLoaded || state.catalogLoading) return;
  if (!isPublicRadioDirectoryEnabled()) {
    setState({
      publicDirectoryEnabled: false,
      catalogLoaded: true,
      catalogLoading: false,
      stations: mergedStationsList([], state.customStations),
    });
    return;
  }
  setState({ catalogLoading: true });
  try {
    const loaded = await loadWorldRadioCatalog();
    const merged = mergedStationsList(loaded.stations, state.customStations);
    const savedLastId = readWorldRadioPreferences(
      state.accountId,
      getLanguage(),
    ).lastStationId;
    const prev = state.currentStation;
    const current =
      (prev && merged.find((s) => s.id === prev.id)) ??
      (savedLastId ? merged.find((s) => s.id === savedLastId) : undefined) ??
      (prev
        ? merged.find(
            (s) =>
              s.httpsReady &&
              s.countryCode.toUpperCase() === prev.countryCode.toUpperCase() &&
              s.city.toLowerCase() === prev.city.toLowerCase(),
          )
        : undefined) ??
      (prev
        ? merged.find(
            (s) =>
              s.httpsReady &&
              s.countryCode.toUpperCase() === prev.countryCode.toUpperCase(),
          )
        : undefined) ??
      merged[0] ??
      null;
    setState({
      catalogLoaded: true,
      catalogLoading: false,
      catalogAttribution: loaded.attribution,
      catalogCountryCount: loaded.countryCount,
      stations: merged,
      currentStation: current,
    });
  } catch {
    setState({ catalogLoaded: true, catalogLoading: false });
  }
}

export async function tuneWorldRadioStation(
  station: WorldRadioStation,
  options?: {
    readonly playStatic?: boolean;
    readonly autoFailover?: boolean;
  },
): Promise<boolean> {
  ensureBotFmBridgeRegistered();
  focusYielded = false;
  claimExclusiveAudioFocusForWorldRadio();
  const myGen = ++tuneGen;
  pendingTuneStarts += 1;

  try {
    // Air-gapped / offline graceful switch to local zero-network ambient soundscape.
    const bridge = await resolveDaemonBridge();
    if (myGen !== tuneGen || focusYielded) return false;
    if (state.airGapped || isOfflineBrowser()) {
      translationSeq += 1;
      clearStreamObservers();
      audioEngine?.suspendSync();
      setState({
        sourceMode: "local-ambient",
        errorCode: "air_gapped",
        hasActiveSession: true,
        currentStation: station,
        translationBusy: false,
        lastTranslation: null,
      });
      persistPreferences();
      await enableBotFm();
      if (myGen !== tuneGen) return false;
      syncDesktopState();
      return false;
    }

    // Stop local Bot FM ambient when tuning a live world radio station.
    if (getBotFmState().enabled) {
      disableBotFm();
    }

    const engine = getEngine();
    if (options?.playStatic !== false) {
      engine.playTuningStatic(220);
    }

    const tried = new Set<string>();
    const pool = filterWorldRadioStations(state);
    let candidate: WorldRadioStation | null = station;
    const maxAttempts =
      options?.autoFailover === false ? 1 : MAX_FAILOVER_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts && candidate; attempt += 1) {
      if (myGen !== tuneGen) return false;
      tried.add(candidate.id);
      clearStreamObservers();

      translationSeq += 1;
      setState({
        sourceMode: "world-radio",
        currentStation: candidate,
        playbackStatus: "buffering",
        icyTitle: null,
        streamBitrateKbps: candidate.bitrate,
        streamBytesDown: 0,
        errorCode: null,
        hasActiveSession: true,
        translationBusy: false,
        lastTranslation: null,
      });

      // Probe stream via local-daemon when available (3s timeout).
      let playUrl = candidate.url;
      let useCors = true;
      const sessionId = createSessionUuid();
      activeSessionId = sessionId;

      if (bridge) {
        const probe = await probeWorldRadioStream(
          bridge,
          candidate.url,
          STREAM_PROBE_TIMEOUT_MS,
        );
        if (myGen !== tuneGen) return false;
        if (probe && !probe.ok) {
          candidate = pickNextStationFromPool(pool, tried);
          continue;
        }
        if (probe?.bitrateKbps) {
          setState({ streamBitrateKbps: probe.bitrateKbps });
        }
        playUrl = buildWorldRadioStreamUrl(bridge, {
          url: probe?.finalUrl || candidate.url,
          stationId: candidate.id,
          sessionId,
        });
        unsubscribeIcy = subscribeWorldRadioIcyEvents(
          bridge,
          sessionId,
          (event) => {
            if (activeSessionId !== sessionId) return;
            if (event.type === "icy_title") {
              setState({ icyTitle: event.title });
              syncMediaSession();
              syncDesktopState();
            } else if (event.type === "stream_stats") {
              setState({
                ...(event.bitrateKbps
                  ? { streamBitrateKbps: event.bitrateKbps }
                  : {}),
                ...(event.bytesReceived !== undefined
                  ? { streamBytesDown: event.bytesReceived }
                  : event.bytesDown !== undefined
                    ? {
                        streamBytesDown:
                          state.streamBytesDown + event.bytesDown,
                      }
                    : {}),
              });
            } else if (event.type === "stream_error") {
              if (myGen === tuneGen && state.playbackStatus === "playing") {
                void roamNextWorldRadioStation({ playStatic: false });
              }
            }
          },
        );
      } else {
        if (isHttpsPage() && !candidate.httpsReady) {
          candidate = pickNextStationFromPool(pool, tried);
          continue;
        }
        const record = observeWorldRadioDirectStream(candidate.url);
        record("active");
        stopDirectObservation = () => record("complete");
        useCors = true;
      }

      const ok = await engine.playStream(playUrl, {
        useCors,
        volume: state.volume,
        muted: state.muted,
        timeoutMs: STREAM_PROBE_TIMEOUT_MS,
      });
      if (myGen !== tuneGen) {
        // A newer tune generation or explicit pause/reset already owns the singleton
        // audio engine; never call engine.pause() from a superseded generation.
        return false;
      }

      if (ok) {
        if (state.playbackStatus !== "playing") {
          setState({ playbackStatus: "playing", errorCode: null });
          notifyWorldRadioPlaybackActive(true);
        }
        recentStationIds = [
          candidate.id,
          ...recentStationIds.filter((id) => id !== candidate!.id),
        ].slice(0, 24);
        recordExploredCountry(candidate.countryCode);
        persistPreferences();
        attachDeviceChangeListener();
        scheduleAutoRoam();
        scheduleListeningMinutes();
        syncMediaSession();
        syncDesktopState();
        void maybeFetchWeatherForStation(candidate);
        return true;
      }

      clearStreamObservers();
      candidate = pickNextStationFromPool(pool, tried);
    }

    if (myGen === tuneGen) {
      clearStreamObservers();
      setState({
        playbackStatus: "error",
        errorCode: "all_streams_failed",
      });
      notifyWorldRadioPlaybackActive(false, {
        hasSession: state.hasActiveSession,
      });
      syncMediaSession();
      syncDesktopState();
    }
    return false;
  } finally {
    pendingTuneStarts = Math.max(0, pendingTuneStarts - 1);
  }
}

export async function roamNextWorldRadioStation(options?: {
  readonly playStatic?: boolean;
}): Promise<boolean> {
  ensureBotFmBridgeRegistered();
  focusYielded = false;
  const myGen = ++tuneGen;
  pendingTuneStarts += 1;
  try {
    await ensureWorldRadioCatalogLoaded();
    if (myGen !== tuneGen || focusYielded) return false;
    const pool = filterWorldRadioStations(state);
    if (pool.length === 0) {
      setState({ errorCode: "no_matching_stations" });
      return false;
    }
    const exclude = new Set(recentStationIds.slice(0, 8));
    if (state.currentStation) exclude.add(state.currentStation.id);
    const next = pickNextStationFromPool(pool, exclude);
    if (!next) return false;
    return await tuneWorldRadioStation(next, {
      playStatic: options?.playStatic ?? true,
    });
  } finally {
    pendingTuneStarts = Math.max(0, pendingTuneStarts - 1);
  }
}

export async function tuneNearestStationToCoords(
  lat: number,
  lon: number,
): Promise<boolean> {
  ensureBotFmBridgeRegistered();
  focusYielded = false;
  const myGen = ++tuneGen;
  pendingTuneStarts += 1;
  try {
    await ensureWorldRadioCatalogLoaded();
    if (myGen !== tuneGen || focusYielded) return false;
    const pool = filterWorldRadioStations(state);
    const nearest =
      findNearestStation(pool, lat, lon) ??
      findNearestStation(state.stations, lat, lon);
    if (!nearest) return false;
    return await tuneWorldRadioStation(nearest, { playStatic: true });
  } finally {
    pendingTuneStarts = Math.max(0, pendingTuneStarts - 1);
  }
}

export function pauseWorldRadioSync(): void {
  tuneGen += 1;
  voiceDropGen += 1;
  translationSeq += 1;
  voiceDropAbort?.abort();
  voiceDropAbort = null;
  clearStreamObservers();
  clearTimers();
  audioEngine?.cancelVoiceDrop?.();
  audioEngine?.suspendSync();
  notifyWorldRadioPlaybackActive(false, {
    hasSession: state.hasActiveSession,
  });
  if (
    state.playbackStatus !== "off" ||
    state.whisperActive ||
    state.translationBusy
  ) {
    setState({
      ...(state.playbackStatus !== "off" ? { playbackStatus: "paused" } : {}),
      ...(state.whisperActive ? { whisperActive: false } : {}),
      ...(state.translationBusy ? { translationBusy: false } : {}),
    });
  }
  syncMediaSession();
  syncDesktopState();
}

export function pauseWorldRadio(): void {
  pauseWorldRadioSync();
}

export function dismissWorldRadioMiniBar(): void {
  tuneGen += 1;
  translationSeq += 1;
  clearStreamObservers();
  clearTimers();
  audioEngine?.suspendSync();
  setState({
    ...(state.playbackStatus !== "off" ? { playbackStatus: "paused" } : {}),
    hasActiveSession: false,
    popoverOpen: false,
    translationBusy: false,
  });
  notifyWorldRadioPlaybackActive(false, { hasSession: false });
  syncMediaSession();
  syncDesktopState();
}

export async function toggleWorldRadioPlayback(): Promise<void> {
  ensureBotFmBridgeRegistered();
  if (state.sourceMode === "local-ambient") {
    const botFm = getBotFmState();
    if (botFm.enabled) {
      disableBotFm();
      setState({ playbackStatus: "paused" });
    } else {
      focusYielded = false;
      const myGen = ++tuneGen;
      pendingTuneStarts += 1;
      try {
        await enableBotFm();
        if (myGen !== tuneGen || focusYielded) return;
        setState({ playbackStatus: "playing", hasActiveSession: true });
      } finally {
        pendingTuneStarts = Math.max(0, pendingTuneStarts - 1);
      }
    }
    syncDesktopState();
    return;
  }

  if (
    state.playbackStatus === "playing" ||
    state.playbackStatus === "buffering"
  ) {
    pauseWorldRadio();
    return;
  }

  focusYielded = false;
  const myGen = ++tuneGen;
  pendingTuneStarts += 1;
  try {
    await ensureWorldRadioCatalogLoaded();
    if (myGen !== tuneGen || focusYielded) return;
    const target =
      state.currentStation ?? filterWorldRadioStations(state)[0] ?? null;
    if (!target) {
      setState({ errorCode: "no_matching_stations" });
      return;
    }
    await tuneWorldRadioStation(target, { playStatic: false });
  } finally {
    pendingTuneStarts = Math.max(0, pendingTuneStarts - 1);
  }
}

export async function setWorldRadioSourceMode(
  mode: WorldRadioSourceMode,
): Promise<void> {
  ensureBotFmBridgeRegistered();
  if (mode === state.sourceMode) return;
  const wasPlaying =
    state.playbackStatus === "playing" || getBotFmState().enabled;
  setState({ sourceMode: mode, errorCode: null });
  persistPreferences();

  if (mode === "local-ambient") {
    pauseWorldRadioSync();
    if (wasPlaying) {
      focusYielded = false;
      const myGen = ++tuneGen;
      pendingTuneStarts += 1;
      try {
        await enableBotFm();
        if (myGen !== tuneGen || focusYielded) return;
        setState({ playbackStatus: "playing", hasActiveSession: true });
      } finally {
        pendingTuneStarts = Math.max(0, pendingTuneStarts - 1);
      }
    }
  } else {
    if (getBotFmState().enabled) disableBotFm();
    if (wasPlaying) {
      focusYielded = false;
      const myGen = ++tuneGen;
      pendingTuneStarts += 1;
      try {
        await ensureWorldRadioCatalogLoaded();
        if (myGen !== tuneGen || focusYielded) return;
        const target =
          state.currentStation ?? filterWorldRadioStations(state)[0] ?? null;
        if (target) {
          await tuneWorldRadioStation(target, { playStatic: true });
        }
      } finally {
        pendingTuneStarts = Math.max(0, pendingTuneStarts - 1);
      }
    }
  }
  syncDesktopState();
}

export function setWorldRadioMuted(muted: boolean): void {
  audioEngine?.setMuted(muted);
  setState({ muted });
  syncBotFmMutedFromWorldRadio(muted);
  syncDesktopState();
}

export function setWorldRadioVolume(volume: number): void {
  const clamped = Math.max(0, Math.min(1, volume));
  audioEngine?.setVolume(clamped);
  setState({ volume: clamped });
}

export function setWorldRadioPopoverOpen(open: boolean): void {
  setState({ popoverOpen: open });
  if (open) {
    void ensureWorldRadioCatalogLoaded();
    void resolveDaemonBridge();
  }
}

export function setWorldRadioGlobeTheme(
  theme: WorldRadioGlobeThemePreference,
): void {
  setState({ globeTheme: theme });
  persistPreferences();
}

export function setWorldRadioLanguageFilterMode(
  mode: WorldRadioLanguageFilterMode,
): void {
  setState({ languageFilterMode: mode });
  persistPreferences();
}

export function toggleWorldRadioSkipLanguage(langCode: string): void {
  const code = langCode.trim().toLowerCase();
  if (!code) return;
  const exists = state.skipKnownLanguages.includes(code);
  const next = exists
    ? state.skipKnownLanguages.filter((l) => l !== code)
    : [...state.skipKnownLanguages, code];
  setState({ skipKnownLanguages: next });
  persistPreferences();
}

export function toggleWorldRadioLearnLanguage(langCode: string): void {
  const code = langCode.trim().toLowerCase();
  if (!code) return;
  const exists = state.learnLanguages.includes(code);
  const next = exists
    ? state.learnLanguages.filter((l) => l !== code)
    : [...state.learnLanguages, code];
  setState({
    learnLanguages: next,
    languageFilterMode: next.length > 0 ? "learn" : state.languageFilterMode,
  });
  persistPreferences();
}

export function setWorldRadioCountryLock(countryCode: string | null): void {
  const normalized = countryCode ? countryCode.trim().toUpperCase() : null;
  setState({ countryLock: normalized });
  persistPreferences();
}

export function setWorldRadioAutoRoamMinutes(
  minutes: WorldRadioAutoRoamMinutes,
): void {
  setState({ autoRoamMinutes: minutes });
  persistPreferences();
  scheduleAutoRoam();
}

export function setWorldRadioWeatherEnabled(enabled: boolean): void {
  setState({ weatherEnabled: enabled });
  persistPreferences();
  if (enabled && state.currentStation) {
    void maybeFetchWeatherForStation(state.currentStation);
  }
}

export function toggleWorldRadioFavorite(
  station: WorldRadioStation = state.currentStation!,
): boolean {
  if (!station) return false;
  const exists = state.favorites.some((f) => f.id === station.id);
  const next = exists
    ? state.favorites.filter((f) => f.id !== station.id)
    : [
        {
          id: station.id,
          name: station.name,
          url: station.url,
          countryCode: station.countryCode,
          city: station.city,
          lat: station.lat,
          lon: station.lon,
          languages: station.languages,
          tags: station.tags,
          bitrate: station.bitrate,
          codec: station.codec,
          httpsReady: station.httpsReady,
          savedAtMs: Date.now(),
        },
        ...state.favorites,
      ].slice(0, MAX_FAVORITE_STATIONS);
  setState({ favorites: next });
  persistPreferences();
  return !exists;
}

export function importWorldRadioPlaylistText(rawText: string): number {
  const parsed = parseCustomStationPlaylist(rawText);
  if (parsed.length === 0) return 0;
  const map = new Map<string, WorldRadioStation>();
  for (const s of state.customStations) map.set(s.id, s);
  for (const s of parsed) map.set(s.id, s);
  const nextCustom = [...map.values()].slice(0, MAX_CUSTOM_STATIONS);
  const publicOnly = state.stations.filter((s) => !s.custom);
  const merged = mergedStationsList(publicOnly, nextCustom);
  setState({
    customStations: nextCustom,
    stations: merged,
    currentStation: state.currentStation ?? parsed[0] ?? null,
    errorCode: null,
  });
  persistPreferences();
  return parsed.length;
}

export async function applyWorldRadioAiTunePrompt(
  prompt: string,
): Promise<boolean> {
  ensureBotFmBridgeRegistered();
  if (state.aiTuneBusy) return false;
  const trimmed = prompt.trim();
  if (!trimmed) {
    clearWorldRadioAiTune();
    return false;
  }
  focusYielded = false;
  const myGen = ++aiTuneGen;
  const myTuneGen = tuneGen;
  pendingAiTuneCount += 1;
  aiTuneAbort?.abort();
  const controller = new AbortController();
  aiTuneAbort = controller;
  setState({ aiTunePrompt: trimmed, aiTuneBusy: true });
  const isStillCurrent = () =>
    myGen === aiTuneGen &&
    myTuneGen === tuneGen &&
    !focusYielded &&
    !controller.signal.aborted;
  try {
    await ensureWorldRadioCatalogLoaded();
    if (!isStillCurrent()) return false;
    const bridge = await resolveDaemonBridge();
    if (!isStillCurrent()) return false;
    const result = await runAiTuneQuery(
      bridge,
      trimmed,
      state.skipKnownLanguages,
      new Date(),
      controller.signal,
      getLanguage(),
    );
    if (!isStillCurrent()) return false;
    const filterIsEmpty = isAiTuneFilterEmpty(result.filter);
    const matched = filterWorldRadioStations({
      ...state,
      aiTuneFilter: result.filter,
    });
    const cityOrNamePreferred = findAiTuneCityOrNameMatches(matched, trimmed);
    if (
      matched.length === 0 ||
      (filterIsEmpty && cityOrNamePreferred.length === 0)
    ) {
      setState({
        aiTuneFilter: filterIsEmpty ? {} : result.filter,
        aiTuneChips: filterIsEmpty ? [] : result.chips,
        aiTuneBusy: false,
        errorCode: "no_matching_stations",
      });
      return false;
    }
    setState({
      aiTuneFilter: result.filter,
      aiTuneChips: result.chips,
      aiTuneBusy: false,
      errorCode: null,
    });
    const pickPool =
      cityOrNamePreferred.length > 0 ? cityOrNamePreferred : matched;
    const pick = pickNextStationFromPool(pickPool, new Set()) ?? pickPool[0]!;
    if (!isStillCurrent()) return false;
    return await tuneWorldRadioStation(pick, { playStatic: true });
  } catch {
    if (myGen === aiTuneGen) setState({ aiTuneBusy: false });
    return false;
  } finally {
    pendingAiTuneCount = Math.max(0, pendingAiTuneCount - 1);
    if (aiTuneAbort === controller) aiTuneAbort = null;
    if (myGen === aiTuneGen && state.aiTuneBusy) {
      setState({ aiTuneBusy: false });
    }
  }
}

export function removeWorldRadioAiChip(chip: WorldRadioAiTuneChip): void {
  const nextFilter = removeAiTuneChip(state.aiTuneFilter, chip);
  const empty = isAiTuneFilterEmpty(nextFilter);
  setState({
    aiTuneFilter: nextFilter,
    aiTuneChips: buildAiTuneChips(nextFilter, getLanguage()),
    ...(empty
      ? {
          aiTunePrompt: "",
          ...(state.errorCode === "no_matching_stations"
            ? { errorCode: null }
            : {}),
        }
      : {}),
  });
}

export function clearWorldRadioAiTune(): void {
  aiTuneGen += 1;
  aiTuneAbort?.abort();
  aiTuneAbort = null;
  setState({
    aiTunePrompt: "",
    aiTuneFilter: {},
    aiTuneChips: [],
    aiTuneBusy: false,
    ...(state.errorCode === "no_matching_stations" ? { errorCode: null } : {}),
  });
}

export async function translateWorldRadioRecent15s(
  targetLanguage?: string,
): Promise<WorldRadioTranslationResult> {
  if (state.translationBusy) {
    return (
      state.lastTranslation ?? {
        ok: false,
        unavailableReason: "busy",
        capturedAtMs: Date.now(),
      }
    );
  }
  const reqSeq = ++translationSeq;
  const reqTuneGen = tuneGen;
  const reqStationId = state.currentStation?.id ?? null;
  const isStale = () =>
    reqSeq !== translationSeq ||
    reqTuneGen !== tuneGen ||
    (state.currentStation?.id ?? null) !== reqStationId;

  const lang = (targetLanguage ?? getLanguage()).trim() || "zh-CN";
  setState({ translationBusy: true });
  const nowMs = Date.now();
  const staleExit = (): WorldRadioTranslationResult => {
    if (reqSeq === translationSeq && state.translationBusy) {
      setState({ translationBusy: false });
    }
    return {
      ok: false,
      unavailableReason: "stale",
      capturedAtMs: nowMs,
    };
  };
  try {
    const bridge = await resolveDaemonBridge();
    if (isStale()) {
      return staleExit();
    }
    if (!bridge) {
      const result: WorldRadioTranslationResult = {
        ok: false,
        unavailableReason: "bridge_unavailable",
        capturedAtMs: nowMs,
      };
      setState({ translationBusy: false, lastTranslation: result });
      return result;
    }
    const captured = audioEngine?.captureRecentWavBase64(15) ?? null;
    const rawDurationSeconds = captured?.durationSec ?? 15;
    const roundedSeconds =
      Number.isFinite(rawDurationSeconds) && rawDurationSeconds > 0
        ? Math.max(1, Math.round(rawDurationSeconds))
        : 15;
    const response = await translateWorldRadioRecent(bridge, {
      ...(activeSessionId ? { session_id: activeSessionId } : {}),
      seconds: roundedSeconds,
      target_language: lang,
      ...(captured?.wavBase64 ? { audio_wav_base64: captured.wavBase64 } : {}),
    });
    if (isStale()) {
      return staleExit();
    }
    if (!response || !response.ok) {
      const result: WorldRadioTranslationResult = {
        ok: false,
        unavailableReason:
          response?.unavailable_reason ||
          (state.daemonHasLocalAsr ? "asr_failed" : "no_local_asr"),
        capturedAtMs: nowMs,
      };
      setState({ translationBusy: false, lastTranslation: result });
      return result;
    }
    const result: WorldRadioTranslationResult = {
      ok: true,
      originalText: response.original_text,
      translatedText: response.translated_text,
      detectedLanguage: response.detected_language,
      modelName: response.model_name,
      capturedAtMs: nowMs,
    };
    setState({ translationBusy: false, lastTranslation: result });
    return result;
  } catch {
    if (isStale()) {
      return staleExit();
    }
    const result: WorldRadioTranslationResult = {
      ok: false,
      unavailableReason: "asr_failed",
      capturedAtMs: nowMs,
    };
    setState({ translationBusy: false, lastTranslation: result });
    return result;
  }
}

export function clearWorldRadioTranslation(): void {
  translationSeq += 1;
  setState({ lastTranslation: null, translationBusy: false });
}

export function startWorldRadioBreak(options: {
  readonly durationMinutes: number;
  readonly recallOnAgentReady?: boolean;
  readonly watchingRoomIds?: readonly string[];
}): void {
  if (breakCountdownTimer !== null) {
    clearTimeout(breakCountdownTimer);
    breakCountdownTimer = null;
  }
  const mins = Math.max(1, Math.min(60, Math.round(options.durationMinutes)));
  const endsAtMs = Date.now() + mins * 60_000;
  setState({
    breakState: {
      active: true,
      durationMinutes: mins,
      endsAtMs,
      recallOnAgentReady: options.recallOnAgentReady ?? false,
      watchingRoomIds: [...(options.watchingRoomIds ?? [])],
      recalled: false,
      recallReason: null,
      recallRoomId: null,
    },
  });
  breakCountdownTimer = setTimeout(() => {
    breakCountdownTimer = null;
    if (state.breakState.active && !state.breakState.recalled) {
      void triggerWorldRadioBreakRecall("break_timer_complete", null);
    }
  }, mins * 60_000);
  syncDesktopState();
}

export function setWorldRadioBreakRecallOnReady(
  enabled: boolean,
  watchingRoomIds: readonly string[],
): void {
  setState({
    breakState: {
      ...state.breakState,
      recallOnAgentReady: enabled,
      watchingRoomIds: enabled ? [...watchingRoomIds] : [],
      recalled: false,
      recallReason: null,
      recallRoomId: null,
    },
  });
  syncDesktopState();
}

export function stopWorldRadioBreak(): void {
  if (breakCountdownTimer !== null) {
    clearTimeout(breakCountdownTimer);
    breakCountdownTimer = null;
  }
  setState({ breakState: INITIAL_BREAK_STATE });
  syncDesktopState();
}

export async function triggerWorldRadioBreakRecall(
  reason: string,
  roomId: string | null,
  notificationCopy?: { readonly title: string; readonly body: string },
): Promise<void> {
  if (breakCountdownTimer !== null) {
    clearTimeout(breakCountdownTimer);
    breakCountdownTimer = null;
  }
  setState({
    breakState: {
      ...state.breakState,
      active: false,
      endsAtMs: null,
      recalled: true,
      recallReason: reason,
      recallRoomId: roomId,
    },
  });
  syncDesktopState();
  const locale = getLanguage();
  const defaultTitle = translate(worldRadioMessages.recallBannerTitle);
  const defaultBody = formatDesktopRecallReason(reason, locale) ?? reason;
  notifyDesktopWorldRadioBreakRecall({
    title: notificationCopy?.title ?? defaultTitle,
    body: notificationCopy?.body ?? defaultBody,
    reason,
    ...(roomId ? { roomId } : {}),
  });
  if (state.playbackStatus === "playing" && audioEngine) {
    const recallGen = tuneGen;
    audioEngine.playCalmChime();
    await audioEngine.fadeOutAndPause(2_500);
    if (recallGen !== tuneGen) return;
    setState({ playbackStatus: "paused" });
    notifyWorldRadioPlaybackActive(false, {
      hasSession: state.hasActiveSession,
    });
    syncDesktopState();
  }
}

export function playWorldRadioDetentClick(): void {
  audioEngine?.playDetentClick();
}

export function readWorldRadioSpectrum4(): readonly [
  number,
  number,
  number,
  number,
] {
  if (state.playbackStatus !== "playing" || state.muted) {
    return [0, 0, 0, 0];
  }
  return audioEngine?.getSpectrum4() ?? [0, 0, 0, 0];
}

export function readWorldRadioBufferFillRatio(): number {
  if (state.playbackStatus !== "playing") return 0;
  return audioEngine?.getRecentBufferFillRatio() ?? 0;
}

export function resetWorldRadioSession(): void {
  invalidatePendingAudioWork({ yieldFocus: false });
  focusYielded = false;
  pendingTuneStarts = 0;
  pendingAiTuneCount = 0;
  clearStreamObservers();
  clearTimers();
  detachDeviceChangeListener();
  for (const unsub of desktopUnsubscribes) unsub();
  desktopUnsubscribes = [];
  openStageCommandHandler = undefined;
  audioEngine?.stop();
  audioEngine = null;
  bridgeChecked = false;
  daemonBridge = null;
  recentStationIds = [];
  notifyWorldRadioPlaybackActive(false, { hasSession: false });
  setState({
    labEnabled: false,
    playbackStatus: "off",
    icyTitle: null,
    streamBitrateKbps: null,
    streamBytesDown: 0,
    errorCode: null,
    hasActiveSession: false,
    popoverOpen: false,
    translationBusy: false,
    lastTranslation: null,
    breakState: INITIAL_BREAK_STATE,
    whisperActive: false,
    lastWhisperText: null,
  });
  syncMediaSession();
  syncDesktopState();
}

/** Test hook to inject a mock audio engine without real HTMLAudio/WebAudio. */
export function setWorldRadioAudioEngineFactoryForTest(
  factory: (() => WorldRadioAudioEngine) | null,
): void {
  engineFactory =
    factory ??
    (() =>
      createWorldRadioAudioEngine({
        onStatusChange: (nextStatus) => {
          setState({ playbackStatus: nextStatus });
          notifyWorldRadioPlaybackActive(nextStatus === "playing", {
            hasSession: state.hasActiveSession,
          });
        },
      }));
}

export function resetWorldRadioForTest(): void {
  resetWorldRadioSession();
  botFmBridgeRegistered = false;
  state = createInitialState();
  emit();
}
