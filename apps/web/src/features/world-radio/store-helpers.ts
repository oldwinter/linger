import { getLanguage, translate } from "@/i18n/language";

import { applyAiTuneFilterWithFallback, isAiTuneFilterEmpty } from "./ai-tuner";
import { syncWorldRadioDesktopState } from "./desktop-bridge";
import { classifyWmoWeatherCode } from "./geo-math";
import { stationClock } from "./station-clock";
import type { WorldRadioState, WorldRadioStation } from "./types";
import { worldRadioUxMessages as wrUx } from "./world-radio-ux.messages";

type WeatherKind = ReturnType<typeof classifyWmoWeatherCode>;

// Repository source files are English-only; Simplified Chinese labels use \uXXXX escapes.
const WEATHER_LABELS_EN: Readonly<Record<WeatherKind, string>> = {
  clear: "Clear",
  cloudy: "Cloudy",
  fog: "Fog",
  drizzle: "Drizzle",
  rain: "Rain",
  snow: "Snow",
  storm: "Storm",
};

const WEATHER_LABELS_ZH: Readonly<Record<WeatherKind, string>> = {
  clear: "\u6674\u6717",
  cloudy: "\u591a\u4e91",
  fog: "\u8584\u96fe",
  drizzle: "\u5fae\u96e8",
  rain: "\u964d\u96e8",
  snow: "\u964d\u96ea",
  storm: "\u96f7\u66b4",
};

const RECALL_REASON_LABELS_EN: Readonly<Record<string, string>> = {
  agent_completed: "Your Agent finished its task",
  needs_you: "An Agent needs your input",
  break_timer_complete: "Your break timer is up",
};

const RECALL_REASON_LABELS_ZH: Readonly<Record<string, string>> = {
  agent_completed: "\u4f60\u7684 Agent \u5df2\u5b8c\u6210\u4efb\u52a1",
  needs_you: "\u6709 Agent \u9700\u8981\u4f60\u5904\u7406",
  break_timer_complete: "\u4f11\u6574\u8ba1\u65f6\u5df2\u7ed3\u675f",
};

function isZhLanguage(locale: string): boolean {
  return locale.trim().toLowerCase().startsWith("zh");
}

export function formatDesktopWeatherLabel(
  temperatureC: number,
  weatherCode: number,
  locale: string = getLanguage(),
): string {
  const kind = classifyWmoWeatherCode(weatherCode);
  const word = isZhLanguage(locale)
    ? WEATHER_LABELS_ZH[kind]
    : WEATHER_LABELS_EN[kind];
  return `${temperatureC}\u00b0C ${word}`;
}

export function formatDesktopRecallReason(
  rawReason: string | null | undefined,
  locale: string = getLanguage(),
): string | undefined {
  const trimmed = rawReason?.trim();
  if (!trimmed) return undefined;
  if (locale === getLanguage()) {
    if (trimmed === "agent_completed") {
      return translate(wrUx.recallReasonAgentCompleted);
    }
    if (trimmed === "needs_you") {
      return translate(wrUx.recallReasonNeedsYou);
    }
    if (trimmed === "break_timer_complete") {
      return translate(wrUx.recallReasonBreakTimerComplete);
    }
  }
  const table = isZhLanguage(locale)
    ? RECALL_REASON_LABELS_ZH
    : RECALL_REASON_LABELS_EN;
  return table[trimmed] ?? trimmed;
}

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

/** Finds stations whose city or station-name tokens directly match a raw AI prompt. */
export function findAiTuneCityOrNameMatches(
  stations: readonly WorldRadioStation[],
  prompt: string,
): WorldRadioStation[] {
  const promptLower = prompt.toLowerCase();
  return stations.filter((s) => {
    const cityLower = s.city.toLowerCase();
    if (cityLower.length >= 3 && promptLower.includes(cityLower)) return true;
    return s.name
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .some((token) => token.length >= 4 && promptLower.includes(token));
  });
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
  const locale = getLanguage();
  const station = current.currentStation;
  const weather = station ? current.weatherByStationId[station.id] : undefined;
  const weatherLabel = weather
    ? formatDesktopWeatherLabel(
        weather.temperatureC,
        weather.weatherCode,
        locale,
      )
    : undefined;
  const localTime = station
    ? (stationClock(station, new Date(), locale)?.text ?? "")
    : "";
  const bitrateKbps =
    current.sourceMode === "world-radio"
      ? (current.streamBitrateKbps ?? station?.bitrate)
      : undefined;
  const formattedRecallReason = formatDesktopRecallReason(
    current.breakState.recallReason,
    locale,
  );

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
    ...(typeof bitrateKbps === "number" && bitrateKbps > 0
      ? { bitrateKbps: Math.round(bitrateKbps) }
      : {}),
    ...(current.icyTitle ? { icyTitle: current.icyTitle } : {}),
    ...(weatherLabel ? { weatherLabel } : {}),
    breakMode: {
      active: current.breakState.active,
      watchingCount: current.breakState.watchingRoomIds.length,
      recalled: current.breakState.recalled,
      ...(formattedRecallReason ? { recallReason: formattedRecallReason } : {}),
    },
  });
}
