import { applyAiTuneFilterWithFallback, isAiTuneFilterEmpty } from "./ai-tuner";
import { syncWorldRadioDesktopState } from "./desktop-bridge";
import { classifyWmoWeatherCode, estimateLocalTime } from "./geo-math";
import type { WorldRadioState, WorldRadioStation } from "./types";

export function isHttpsPage(): boolean {
  return (
    typeof window !== "undefined" && window.location?.protocol === "https:"
  );
}

export function isOfflineBrowser(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export function createSessionUuid(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `wr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function mergedStationsList(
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

export type WorldRadioStationFilterInput = Pick<
  WorldRadioState,
  | "stations"
  | "daemonBridgeAvailable"
  | "countryLock"
  | "languageFilterMode"
  | "skipKnownLanguages"
  | "learnLanguages"
  | "aiTuneFilter"
>;

/** Filters available stations by HTTPS safety, country lock, language mode, and AI-tune chips. */
export function filterWorldRadioStations(
  current: WorldRadioStationFilterInput,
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

export function syncWorldRadioMediaSession(
  current: WorldRadioState,
  handlers: {
    readonly onPlay: () => void;
    readonly onPause: () => void;
    readonly onNext: () => void;
  },
): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) {
    return;
  }
  const session = navigator.mediaSession;
  if (!session) return;

  const active =
    current.hasActiveSession &&
    (current.playbackStatus === "playing" ||
      current.playbackStatus === "paused" ||
      current.playbackStatus === "buffering");

  if (!active || !current.currentStation) {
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

  const station = current.currentStation;
  try {
    if (typeof MediaMetadata === "function") {
      session.metadata = new MediaMetadata({
        title: current.icyTitle || station.name,
        artist: `${station.city}, ${station.countryCode}`,
        album: "LingerX World Radio",
      });
    }
    session.playbackState =
      current.playbackStatus === "playing" ? "playing" : "paused";
    session.setActionHandler("play", handlers.onPlay);
    session.setActionHandler("pause", handlers.onPause);
    session.setActionHandler("nexttrack", handlers.onNext);
  } catch {
    // Ignore unsupported MediaSession action handlers.
  }
}

export function syncWorldRadioDesktopSnapshot(current: WorldRadioState): void {
  const station = current.currentStation;
  const weather = station ? current.weatherByStationId[station.id] : undefined;
  const weatherLabel = weather
    ? `${weather.temperatureC}\u00b0C ${classifyWmoWeatherCode(weather.weatherCode)}`
    : undefined;
  const localTime = station ? estimateLocalTime(station.lon).hhmm : "";

  syncWorldRadioDesktopState({
    labEnabled: current.labEnabled,
    playing: current.playbackStatus === "playing",
    buffering: current.playbackStatus === "buffering",
    muted: current.muted,
    sourceMode: current.sourceMode,
    airGapped: current.airGapped,
    stationId: station?.id ?? "",
    stationName: station?.name ?? "",
    city: station?.city ?? "",
    countryCode: station?.countryCode ?? "",
    localTime,
    ...(current.icyTitle ? { icyTitle: current.icyTitle } : {}),
    ...(weatherLabel ? { weatherLabel } : {}),
    breakMode: {
      active: current.breakState.active,
      watchingCount: current.breakState.watchingRoomIds.length,
      recalled: current.breakState.recalled,
      ...(current.breakState.recallReason
        ? { recallReason: current.breakState.recallReason }
        : {}),
    },
  });
}
