import { useSyncExternalStore } from "react";

import {
  claimExclusiveAudioFocusForWorldRadio,
  disableBotFm,
  enableBotFm,
  getBotFmState,
  notifyWorldRadioPlaybackActive,
  registerWorldRadioAudioBridge,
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
import { getLanguage } from "@/i18n/language";

import {
  applyAiTuneFilterWithFallback,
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
  notifyDesktopWorldRadioBreakRecall,
  subscribeDesktopWorldRadioCommands,
  subscribeDesktopWorldRadioPowerEvents,
  syncWorldRadioDesktopState,
} from "./desktop-bridge";
import {
  classifyWmoWeatherCode,
  estimateLocalTime,
  findNearestStation,
} from "./geo-math";
import type {
  WorldRadioAiTuneChip,
  WorldRadioAiTuneFilter,
  WorldRadioAutoRoamMinutes,
  WorldRadioBreakState,
  WorldRadioDesktopCommand,
  WorldRadioFavoriteStation,
  WorldRadioGlobeThemePreference,
  WorldRadioLanguageFilterMode,
  WorldRadioPersistedPreferences,
  WorldRadioSourceMode,
  WorldRadioStation,
  WorldRadioTranslationResult,
  WorldRadioWeatherInfo,
} from "./types";
import {
  createWorldRadioAudioEngine,
  type WorldRadioAudioEngine,
  type WorldRadioAudioEngineStatus,
} from "./world-radio-audio-engine";
import {
  MAX_CUSTOM_STATIONS,
  MAX_FAVORITE_STATIONS,
  createDefaultWorldRadioPreferences,
  readWorldRadioPreferences,
  writeWorldRadioPreferences,
} from "./world-radio-storage";

export type WorldRadioErrorCode =
  | "all_streams_failed"
  | "air_gapped"
  | "no_matching_stations"
  | null;

export interface WorldRadioState {
  readonly accountId: string | undefined;
  readonly labEnabled: boolean;
  readonly publicDirectoryEnabled: boolean;
  readonly catalogLoaded: boolean;
  readonly catalogLoading: boolean;
  readonly catalogAttribution: string;
  readonly catalogCountryCount: number;
  readonly stations: readonly WorldRadioStation[];
  readonly currentStation: WorldRadioStation | null;
  readonly sourceMode: WorldRadioSourceMode;
  readonly playbackStatus: WorldRadioAudioEngineStatus;
  readonly muted: boolean;
  readonly volume: number;
  readonly icyTitle: string | null;
  readonly streamBitrateKbps: number | null;
  readonly streamBytesDown: number;
  readonly daemonBridgeAvailable: boolean;
  readonly daemonHasLocalAsr: boolean;
  readonly daemonHasLocalTts: boolean;
  readonly airGapped: boolean;
  readonly errorCode: WorldRadioErrorCode;
  readonly hasActiveSession: boolean;
  readonly popoverOpen: boolean;
  readonly globeTheme: WorldRadioGlobeThemePreference;
  readonly languageFilterMode: WorldRadioLanguageFilterMode;
  readonly skipKnownLanguages: readonly string[];
  readonly learnLanguages: readonly string[];
  readonly countryLock: string | null;
  readonly autoRoamMinutes: WorldRadioAutoRoamMinutes;
  readonly weatherEnabled: boolean;
  readonly weatherByStationId: Readonly<Record<string, WorldRadioWeatherInfo>>;
  readonly duckFactor: number;
  readonly favorites: readonly WorldRadioFavoriteStation[];
  readonly customStations: readonly WorldRadioStation[];
  readonly exploredCountries: readonly string[];
  readonly totalMinutes: number;
  readonly aiTunePrompt: string;
  readonly aiTuneFilter: WorldRadioAiTuneFilter;
  readonly aiTuneChips: readonly WorldRadioAiTuneChip[];
  readonly aiTuneBusy: boolean;
  readonly translationBusy: boolean;
  readonly lastTranslation: WorldRadioTranslationResult | null;
  readonly breakState: WorldRadioBreakState;
  readonly whisperActive: boolean;
  readonly lastWhisperText: string | null;
  readonly lastDesktopCommand: WorldRadioDesktopCommand | null;
}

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
      notifyWorldRadioPlaybackActive(nextStatus === "playing");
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
let breakCountdownTimer: ReturnType<typeof setTimeout> | null = null;
let tuneGen = 0;
let recentStationIds: string[] = [];
let desktopUnsubscribes: (() => void)[] = [];
let openStageCommandHandler: ((breakMinutes?: number) => void) | undefined;
let deviceChangeAttached = false;
let lastAudioOutputCount: number | null = null;
let botFmBridgeRegistered = false;

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<WorldRadioState>): void {
  state = { ...state, ...patch };
  emit();
}

function createSessionUuid(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `wr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isHttpsPage(): boolean {
  return (
    typeof window !== "undefined" && window.location?.protocol === "https:"
  );
}

function isOfflineBrowser(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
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

function ensureBotFmBridgeRegistered(): void {
  if (botFmBridgeRegistered) return;
  botFmBridgeRegistered = true;
  registerWorldRadioAudioBridge({
    isPlaying: () => state.playbackStatus === "playing",
    isActiveSession: () => state.hasActiveSession,
    pauseForExclusiveAudio: () => {
      if (
        state.playbackStatus !== "playing" &&
        state.playbackStatus !== "buffering"
      ) {
        return false;
      }
      pauseWorldRadioSync();
      return true;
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
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) {
    return;
  }
  const session = navigator.mediaSession;
  if (!session) return;

  const active =
    state.hasActiveSession &&
    (state.playbackStatus === "playing" ||
      state.playbackStatus === "paused" ||
      state.playbackStatus === "buffering");

  if (!active || !state.currentStation) {
    try {
      session.metadata = null;
      session.playbackState = "none";
      session.setActionHandler("play", null);
      session.setActionHandler("pause", null);
      session.setActionHandler("nexttrack", null);
    } catch {
      // Some browsers restrict MediaSession handler clearing.
    }
    return;
  }

  const station = state.currentStation;
  try {
    if (typeof MediaMetadata === "function") {
      session.metadata = new MediaMetadata({
        title: state.icyTitle || station.name,
        artist: `${station.city}, ${station.countryCode}`,
        album: "LingerX World Radio",
      });
    }
    session.playbackState =
      state.playbackStatus === "playing" ? "playing" : "paused";
    session.setActionHandler("play", () => {
      void toggleWorldRadioPlayback();
    });
    session.setActionHandler("pause", () => {
      pauseWorldRadio();
    });
    session.setActionHandler("nexttrack", () => {
      void roamNextWorldRadioStation({ playStatic: true });
    });
  } catch {
    // Ignore unsupported MediaSession action handlers.
  }
}

function syncDesktopState(): void {
  const station = state.currentStation;
  const weather = station ? state.weatherByStationId[station.id] : undefined;
  const weatherLabel = weather
    ? `${weather.temperatureC}\u00b0C ${classifyWmoWeatherCode(weather.weatherCode)}`
    : undefined;
  const localTime = station ? estimateLocalTime(station.lon).hhmm : "";

  syncWorldRadioDesktopState({
    labEnabled: state.labEnabled,
    playing: state.playbackStatus === "playing",
    buffering: state.playbackStatus === "buffering",
    muted: state.muted,
    sourceMode: state.sourceMode,
    airGapped: state.airGapped,
    stationId: station?.id ?? "",
    stationName: station?.name ?? "",
    city: station?.city ?? "",
    countryCode: station?.countryCode ?? "",
    localTime,
    ...(state.icyTitle ? { icyTitle: state.icyTitle } : {}),
    ...(weatherLabel ? { weatherLabel } : {}),
    breakMode: {
      active: state.breakState.active,
      watchingCount: state.breakState.watchingRoomIds.length,
      recalled: state.breakState.recalled,
      ...(state.breakState.recallReason
        ? { recallReason: state.breakState.recallReason }
        : {}),
    },
  });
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

function mergedStationsList(
  publicStations: readonly WorldRadioStation[],
  customStations: readonly WorldRadioStation[],
): WorldRadioStation[] {
  if (customStations.length === 0) return [...publicStations];
  const seen = new Set<string>();
  const out: WorldRadioStation[] = [];
  for (const s of customStations) {
    seen.add(s.id);
    out.push(s);
  }
  for (const s of publicStations) {
    if (!seen.has(s.id)) out.push(s);
  }
  return out;
}

/** Filters available stations by HTTPS safety, country lock, language mode, and AI-tune chips. */
export function filterWorldRadioStations(
  current: WorldRadioState,
  now: Date = new Date(),
): WorldRadioStation[] {
  const requireHttps = !current.daemonBridgeAvailable && isHttpsPage();
  let pool = current.stations.filter((station) =>
    requireHttps ? station.httpsReady : true,
  );

  if (current.countryLock) {
    const locked = pool.filter(
      (s) => s.countryCode.toUpperCase() === current.countryLock,
    );
    if (locked.length > 0) pool = locked;
  }

  if (
    current.languageFilterMode === "skip-known" &&
    current.skipKnownLanguages.length > 0
  ) {
    const skip = new Set(
      current.skipKnownLanguages.map((l) => l.toLowerCase()),
    );
    const unfamiliar = pool.filter(
      (s) =>
        s.languages.length === 0 ||
        !s.languages.some((l) => skip.has(l.toLowerCase())),
    );
    if (unfamiliar.length > 0) pool = unfamiliar;
  } else if (
    current.languageFilterMode === "learn" &&
    current.learnLanguages.length > 0
  ) {
    const learn = new Set(current.learnLanguages.map((l) => l.toLowerCase()));
    const learning = pool.filter((s) =>
      s.languages.some((l) => learn.has(l.toLowerCase())),
    );
    if (learning.length > 0) pool = learning;
  }

  if (!isAiTuneFilterEmpty(current.aiTuneFilter)) {
    const aiMatched = applyAiTuneFilterWithFallback(
      pool,
      current.aiTuneFilter,
      now,
    );
    if (aiMatched.length > 0) {
      pool = aiMatched;
    } else {
      // Relax language filter if AI prompt explicitly asked for a specific combo.
      const globalAi = applyAiTuneFilterWithFallback(
        current.stations.filter((s) => (requireHttps ? s.httpsReady : true)),
        current.aiTuneFilter,
        now,
      );
      if (globalAi.length > 0) pool = globalAi;
    }
  }

  return pool;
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
  if (state.playbackStatus !== "playing" || state.muted) return false;
  const botFm = getBotFmState();
  const isPriority =
    signal.kind === "needs_you" ||
    signal.kind === "milestone" ||
    signal.kind === "done";
  if (!isPriority && botFm.djMode !== "all_key_events") return false;

  const engine = getEngine();
  setState({ whisperActive: true, lastWhisperText: signal.summary });

  try {
    let audioBase64: string | undefined;
    const bridge = await resolveDaemonBridge();
    if (bridge && state.daemonHasLocalTts && botFm.djMode !== "off") {
      const whisper = await requestWorldRadioTtsWhisper(bridge, {
        text: signal.summary,
        language: signal.locale ?? getLanguage(),
        speed: 1.0,
      });
      audioBase64 = whisper?.audio_base64;
    }

    if (!audioBase64 && botFm.djMode !== "off") {
      const dj = await requestBotFmDjWhisper({
        event_kind: signal.kind,
        summary: signal.summary,
        actor_name: signal.actorName,
        room_name: signal.roomName,
        locale: signal.locale ?? getLanguage(),
      });
      if (!dj?.skipped_reason) {
        audioBase64 = dj?.audio_base64;
      }
    }

    if (audioBase64) {
      await engine.playVoiceDrop(audioBase64, state.duckFactor);
    } else if (botFm.earconsEnabled) {
      engine.duck(state.duckFactor);
      engine.playCalmChime();
      await new Promise<void>((resolve) => setTimeout(resolve, 900));
      engine.unduck();
    }
    return true;
  } finally {
    setState({ whisperActive: false });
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
  claimExclusiveAudioFocusForWorldRadio();
  const myGen = ++tuneGen;

  // Air-gapped / offline graceful switch to local zero-network ambient soundscape.
  const bridge = await resolveDaemonBridge();
  if (myGen !== tuneGen) return false;
  if (state.airGapped || isOfflineBrowser()) {
    setState({
      sourceMode: "local-ambient",
      errorCode: "air_gapped",
      hasActiveSession: true,
      currentStation: station,
    });
    persistPreferences();
    await enableBotFm();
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

    setState({
      sourceMode: "world-radio",
      currentStation: candidate,
      playbackStatus: "buffering",
      icyTitle: null,
      streamBitrateKbps: candidate.bitrate,
      streamBytesDown: 0,
      errorCode: null,
      hasActiveSession: true,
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
                  ? { streamBytesDown: state.streamBytesDown + event.bytesDown }
                  : {}),
            });
          } else if (event.type === "stream_error") {
            if (state.playbackStatus === "playing") {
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
      engine.pause();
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
    notifyWorldRadioPlaybackActive(false);
    syncMediaSession();
    syncDesktopState();
  }
  return false;
}

export async function roamNextWorldRadioStation(options?: {
  readonly playStatic?: boolean;
}): Promise<boolean> {
  await ensureWorldRadioCatalogLoaded();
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
}

export async function tuneNearestStationToCoords(
  lat: number,
  lon: number,
): Promise<boolean> {
  await ensureWorldRadioCatalogLoaded();
  const pool = filterWorldRadioStations(state);
  const nearest =
    findNearestStation(pool, lat, lon) ??
    findNearestStation(state.stations, lat, lon);
  if (!nearest) return false;
  return await tuneWorldRadioStation(nearest, { playStatic: true });
}

export function pauseWorldRadioSync(): void {
  tuneGen += 1;
  clearStreamObservers();
  clearTimers();
  audioEngine?.suspendSync();
  notifyWorldRadioPlaybackActive(false);
  if (state.playbackStatus !== "off") {
    setState({ playbackStatus: "paused" });
  }
  syncMediaSession();
  syncDesktopState();
}

export function pauseWorldRadio(): void {
  pauseWorldRadioSync();
}

export async function toggleWorldRadioPlayback(): Promise<void> {
  if (state.sourceMode === "local-ambient") {
    const botFm = getBotFmState();
    if (botFm.enabled) {
      disableBotFm();
      setState({ playbackStatus: "paused" });
    } else {
      await enableBotFm();
      setState({ playbackStatus: "playing", hasActiveSession: true });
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

  await ensureWorldRadioCatalogLoaded();
  const target =
    state.currentStation ?? filterWorldRadioStations(state)[0] ?? null;
  if (!target) {
    setState({ errorCode: "no_matching_stations" });
    return;
  }
  await tuneWorldRadioStation(target, { playStatic: false });
}

export async function setWorldRadioSourceMode(
  mode: WorldRadioSourceMode,
): Promise<void> {
  if (mode === state.sourceMode) return;
  const wasPlaying =
    state.playbackStatus === "playing" || getBotFmState().enabled;
  setState({ sourceMode: mode, errorCode: null });
  persistPreferences();

  if (mode === "local-ambient") {
    pauseWorldRadioSync();
    if (wasPlaying) {
      await enableBotFm();
      setState({ playbackStatus: "playing", hasActiveSession: true });
    }
  } else {
    if (getBotFmState().enabled) disableBotFm();
    if (wasPlaying) {
      await ensureWorldRadioCatalogLoaded();
      const target =
        state.currentStation ?? filterWorldRadioStations(state)[0] ?? null;
      if (target) {
        await tuneWorldRadioStation(target, { playStatic: true });
      }
    }
  }
  syncDesktopState();
}

export function setWorldRadioMuted(muted: boolean): void {
  audioEngine?.setMuted(muted);
  setState({ muted });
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
  const trimmed = prompt.trim();
  if (!trimmed) {
    clearWorldRadioAiTune();
    return false;
  }
  setState({ aiTunePrompt: trimmed, aiTuneBusy: true });
  await ensureWorldRadioCatalogLoaded();
  try {
    const bridge = await resolveDaemonBridge();
    const result = await runAiTuneQuery(
      bridge,
      trimmed,
      state.skipKnownLanguages,
      new Date(),
    );
    setState({
      aiTuneFilter: result.filter,
      aiTuneChips: result.chips,
      aiTuneBusy: false,
      errorCode: null,
    });
    const matched = filterWorldRadioStations(state);
    if (matched.length === 0) {
      setState({ errorCode: "no_matching_stations" });
      return false;
    }
    const promptLower = trimmed.toLowerCase();
    const cityOrNamePreferred = matched.filter((s) => {
      const cityLower = s.city.toLowerCase();
      if (cityLower.length >= 3 && promptLower.includes(cityLower)) return true;
      return s.name
        .toLowerCase()
        .split(/[^a-z0-9]+/u)
        .some((token) => token.length >= 4 && promptLower.includes(token));
    });
    const pickPool =
      cityOrNamePreferred.length > 0 ? cityOrNamePreferred : matched;
    const pick = pickNextStationFromPool(pickPool, new Set()) ?? pickPool[0]!;
    return await tuneWorldRadioStation(pick, { playStatic: true });
  } catch {
    setState({ aiTuneBusy: false });
    return false;
  }
}

export function removeWorldRadioAiChip(chip: WorldRadioAiTuneChip): void {
  const nextFilter = removeAiTuneChip(state.aiTuneFilter, chip);
  setState({
    aiTuneFilter: nextFilter,
    aiTuneChips: buildAiTuneChips(nextFilter),
    ...(isAiTuneFilterEmpty(nextFilter) ? { aiTunePrompt: "" } : {}),
  });
}

export function clearWorldRadioAiTune(): void {
  setState({
    aiTunePrompt: "",
    aiTuneFilter: {},
    aiTuneChips: [],
    errorCode: null,
  });
}

export async function translateWorldRadioRecent15s(
  targetLanguage?: string,
): Promise<WorldRadioTranslationResult> {
  const lang = (targetLanguage ?? getLanguage()).trim() || "zh-CN";
  setState({ translationBusy: true });
  const nowMs = Date.now();
  try {
    const bridge = await resolveDaemonBridge();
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
    const response = await translateWorldRadioRecent(bridge, {
      ...(activeSessionId ? { session_id: activeSessionId } : {}),
      seconds: captured?.durationSec ?? 15,
      target_language: lang,
      ...(captured?.wavBase64 ? { audio_wav_base64: captured.wavBase64 } : {}),
    });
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
  setState({ lastTranslation: null });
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
  notifyDesktopWorldRadioBreakRecall({
    title: notificationCopy?.title ?? "Your Agent is ready",
    body: notificationCopy?.body ?? reason,
    reason,
    ...(roomId ? { roomId } : {}),
  });
  if (state.playbackStatus === "playing" && audioEngine) {
    audioEngine.playCalmChime();
    await audioEngine.fadeOutAndPause(2_500);
    setState({ playbackStatus: "paused" });
    notifyWorldRadioPlaybackActive(false);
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
  tuneGen += 1;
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
  notifyWorldRadioPlaybackActive(false);
  setState({
    labEnabled: false,
    playbackStatus: "off",
    icyTitle: null,
    streamBitrateKbps: null,
    streamBytesDown: 0,
    errorCode: null,
    hasActiveSession: false,
    popoverOpen: false,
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
          notifyWorldRadioPlaybackActive(nextStatus === "playing");
        },
      }));
}

export function resetWorldRadioForTest(): void {
  resetWorldRadioSession();
  botFmBridgeRegistered = false;
  state = createInitialState();
  emit();
}
