import { useSyncExternalStore } from "react";

import {
  findOfflineAtmosphereCity,
  type OfflineAtmosphereCity,
} from "./live-atmosphere-cities";
import { getThemePreference, subscribeToTheme } from "./theme";

export const ATMOSPHERE_STORAGE_KEY = "linger.atmosphere.v1";

export type AtmospherePhase = "dawn" | "noon" | "dusk" | "night";
export type AtmospherePhasePreference = "auto" | AtmospherePhase;
export type AtmosphereSource = "local" | "city" | "world-radio" | "manual";

export interface WorldRadioAtmosphereStation {
  readonly city: string;
  readonly countryCode: string;
  readonly lat: number;
  readonly lon: number;
}

export interface LiveAtmospherePreferences {
  readonly enabled: boolean;
  readonly cityId: string | null;
  readonly phaseOverride: AtmospherePhasePreference;
  readonly syncWorldRadio: boolean;
}

export interface LiveAtmosphereState {
  readonly preferences: LiveAtmospherePreferences;
  readonly phase: AtmospherePhase;
  readonly source: AtmosphereSource;
  readonly activeCity: OfflineAtmosphereCity | null;
  readonly worldRadioStation: WorldRadioAtmosphereStation | null;
  readonly suppressedByBlackTheme: boolean;
  readonly effectiveEnabled: boolean;
}

const DEFAULT_PREFERENCES: LiveAtmospherePreferences = {
  enabled: true,
  cityId: null,
  phaseOverride: "auto",
  syncWorldRadio: true,
};

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const TICK_INTERVAL_MS = 60_000;

const listeners = new Set<() => void>();
let worldRadioStation: WorldRadioAtmosphereStation | null = null;
let currentPreferences: LiveAtmospherePreferences = readStoredPreferences();
let currentState: LiveAtmosphereState = computeState(
  currentPreferences,
  worldRadioStation,
  new Date(),
);
let cleanupRuntime: (() => void) | undefined;

function isPhase(value: unknown): value is AtmospherePhase {
  return (
    value === "dawn" ||
    value === "noon" ||
    value === "dusk" ||
    value === "night"
  );
}

function isPhasePreference(value: unknown): value is AtmospherePhasePreference {
  return value === "auto" || isPhase(value);
}

function normalizePreferences(raw: unknown): LiveAtmospherePreferences {
  if (!raw || typeof raw !== "object") return DEFAULT_PREFERENCES;
  const candidate = raw as Partial<LiveAtmospherePreferences>;
  const cityId =
    typeof candidate.cityId === "string" &&
    findOfflineAtmosphereCity(candidate.cityId)
      ? candidate.cityId
      : null;
  return {
    enabled:
      typeof candidate.enabled === "boolean"
        ? candidate.enabled
        : DEFAULT_PREFERENCES.enabled,
    cityId,
    phaseOverride: isPhasePreference(candidate.phaseOverride)
      ? candidate.phaseOverride
      : DEFAULT_PREFERENCES.phaseOverride,
    syncWorldRadio:
      typeof candidate.syncWorldRadio === "boolean"
        ? candidate.syncWorldRadio
        : DEFAULT_PREFERENCES.syncWorldRadio,
  };
}

export function readStoredPreferences(): LiveAtmospherePreferences {
  try {
    const raw = localStorage.getItem(ATMOSPHERE_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFERENCES;
    return normalizePreferences(JSON.parse(raw));
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

function writeStoredPreferences(next: LiveAtmospherePreferences): void {
  try {
    localStorage.setItem(ATMOSPHERE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Keep session preference in memory when browser storage is unavailable.
  }
}

/**
 * Pure offline solar elevation (Spencer's formula, zero network or geolocation).
 */
export function computeOfflineSolarElevationDeg(
  lat: number,
  lon: number,
  now: Date = new Date(),
): number {
  const startOfYear = Date.UTC(now.getUTCFullYear(), 0, 1);
  const dayOfYear = (now.getTime() - startOfYear) / 86_400_000 + 1;
  const fractionalYear = ((2 * Math.PI) / 365.2422) * (dayOfYear - 1);

  const declRad =
    0.006918 -
    0.399912 * Math.cos(fractionalYear) +
    0.070257 * Math.sin(fractionalYear) -
    0.006758 * Math.cos(2 * fractionalYear) +
    0.000907 * Math.sin(2 * fractionalYear) -
    0.002697 * Math.cos(3 * fractionalYear) +
    0.00148 * Math.sin(3 * fractionalYear);

  const eqTimeMin =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(fractionalYear) -
      0.032077 * Math.sin(fractionalYear) -
      0.014615 * Math.cos(2 * fractionalYear) -
      0.040849 * Math.sin(2 * fractionalYear));

  const utcMinutes =
    now.getUTCHours() * 60 + now.getUTCMinutes() + now.getUTCSeconds() / 60;
  let subsolarLon = 180 - (utcMinutes + eqTimeMin) / 4;
  subsolarLon = ((((subsolarLon + 180) % 360) + 360) % 360) - 180;

  const latRad = lat * DEG_TO_RAD;
  const dLonRad = (lon - subsolarLon) * DEG_TO_RAD;
  const sinAlt =
    Math.sin(latRad) * Math.sin(declRad) +
    Math.cos(latRad) * Math.cos(declRad) * Math.cos(dLonRad);
  return Math.asin(Math.max(-1, Math.min(1, sinAlt))) * RAD_TO_DEG;
}

/**
 * Resolves dawn / noon / dusk / night purely offline from coordinates and time.
 */
export function computeAtmospherePhaseForCoords(
  lat: number,
  lon: number,
  now: Date = new Date(),
): AtmospherePhase {
  const elev = computeOfflineSolarElevationDeg(lat, lon, now);
  if (elev >= 12) return "noon";
  if (elev <= -6) return "night";
  // Twilight band (-6° to +12°): distinguish morning dawn from evening dusk via solar hour.
  const utcHours = now.getUTCHours() + now.getUTCMinutes() / 60;
  const approxLocalHour = (((utcHours + lon / 15) % 24) + 24) % 24;
  return approxLocalHour < 12 ? "dawn" : "dusk";
}

/**
 * Pure local wall-clock fallback (zero coordinates, zero location permissions).
 */
export function computeAtmospherePhaseForLocalClock(
  now: Date = new Date(),
): AtmospherePhase {
  const hour = now.getHours() + now.getMinutes() / 60;
  if (hour >= 5.25 && hour < 8.5) return "dawn";
  if (hour >= 8.5 && hour < 16.75) return "noon";
  if (hour >= 16.75 && hour < 20.0) return "dusk";
  return "night";
}

function computeState(
  preferences: LiveAtmospherePreferences,
  station: WorldRadioAtmosphereStation | null,
  now: Date,
): LiveAtmosphereState {
  const suppressedByBlackTheme = getThemePreference() === "black";
  const effectiveEnabled = preferences.enabled && !suppressedByBlackTheme;
  const activeCity = findOfflineAtmosphereCity(preferences.cityId) ?? null;

  let phase: AtmospherePhase;
  let source: AtmosphereSource;

  if (preferences.phaseOverride !== "auto") {
    phase = preferences.phaseOverride;
    source = "manual";
  } else if (preferences.syncWorldRadio && station) {
    phase = computeAtmospherePhaseForCoords(station.lat, station.lon, now);
    source = "world-radio";
  } else if (activeCity) {
    phase = computeAtmospherePhaseForCoords(
      activeCity.lat,
      activeCity.lon,
      now,
    );
    source = "city";
  } else {
    phase = computeAtmospherePhaseForLocalClock(now);
    source = "local";
  }

  return {
    preferences,
    phase,
    source,
    activeCity,
    worldRadioStation: station,
    suppressedByBlackTheme,
    effectiveEnabled,
  };
}

function statesEqual(a: LiveAtmosphereState, b: LiveAtmosphereState): boolean {
  return (
    a.effectiveEnabled === b.effectiveEnabled &&
    a.suppressedByBlackTheme === b.suppressedByBlackTheme &&
    a.phase === b.phase &&
    a.source === b.source &&
    a.activeCity?.id === b.activeCity?.id &&
    a.worldRadioStation?.city === b.worldRadioStation?.city &&
    a.worldRadioStation?.lat === b.worldRadioStation?.lat &&
    a.worldRadioStation?.lon === b.worldRadioStation?.lon &&
    a.preferences.enabled === b.preferences.enabled &&
    a.preferences.cityId === b.preferences.cityId &&
    a.preferences.phaseOverride === b.preferences.phaseOverride &&
    a.preferences.syncWorldRadio === b.preferences.syncWorldRadio
  );
}

function applyAtmosphereToDocument(state: LiveAtmosphereState): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.atmosphere = state.effectiveEnabled ? "on" : "off";
  root.dataset.atmospherePhase = state.phase;
  root.dataset.atmosphereSource = state.source;
}

function recomputeAndCommit(now: Date = new Date()): void {
  const next = computeState(currentPreferences, worldRadioStation, now);
  applyAtmosphereToDocument(next);
  if (statesEqual(currentState, next)) return;
  currentState = next;
  for (const listener of listeners) listener();
}

export function getLiveAtmosphereSnapshot(): LiveAtmosphereState {
  return currentState;
}

export function updateLiveAtmospherePreferences(
  patch: Partial<LiveAtmospherePreferences>,
): void {
  currentPreferences = normalizePreferences({
    ...currentPreferences,
    ...patch,
  });
  writeStoredPreferences(currentPreferences);
  recomputeAndCommit();
}

export function setLiveAtmosphereEnabled(enabled: boolean): void {
  updateLiveAtmospherePreferences({ enabled });
}

export function setLiveAtmosphereCity(cityId: string | null): void {
  updateLiveAtmospherePreferences({ cityId });
}

export function setLiveAtmospherePhaseOverride(
  phaseOverride: AtmospherePhasePreference,
): void {
  updateLiveAtmospherePreferences({ phaseOverride });
}

export function setLiveAtmosphereSyncWorldRadio(syncWorldRadio: boolean): void {
  updateLiveAtmospherePreferences({ syncWorldRadio });
}

/**
 * Called by World Radio whenever playback tunes or stops so the ambient sky
 * smoothly follows the station's offline astronomical phase.
 */
export function publishWorldRadioAtmosphereStation(
  station: WorldRadioAtmosphereStation | null,
): void {
  if (
    worldRadioStation?.city === station?.city &&
    worldRadioStation?.lat === station?.lat &&
    worldRadioStation?.lon === station?.lon
  ) {
    return;
  }
  worldRadioStation = station;
  recomputeAndCommit();
}

export function subscribeToLiveAtmosphere(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function initLiveAtmosphere(): void {
  currentPreferences = readStoredPreferences();
  recomputeAndCommit();
  if (typeof window === "undefined" || cleanupRuntime) return;

  const unsubscribeTheme = subscribeToTheme(() => {
    recomputeAndCommit();
  });

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== ATMOSPHERE_STORAGE_KEY) return;
    currentPreferences = readStoredPreferences();
    recomputeAndCommit();
  };
  window.addEventListener("storage", handleStorage);

  const timer = window.setInterval(() => {
    recomputeAndCommit();
  }, TICK_INTERVAL_MS);

  cleanupRuntime = () => {
    unsubscribeTheme();
    window.removeEventListener("storage", handleStorage);
    window.clearInterval(timer);
  };
}

export function useLiveAtmosphere(): LiveAtmosphereState & {
  readonly setEnabled: (enabled: boolean) => void;
  readonly setCityId: (cityId: string | null) => void;
  readonly setPhaseOverride: (phase: AtmospherePhasePreference) => void;
  readonly setSyncWorldRadio: (sync: boolean) => void;
} {
  const state = useSyncExternalStore(
    subscribeToLiveAtmosphere,
    getLiveAtmosphereSnapshot,
    getLiveAtmosphereSnapshot,
  );
  return {
    ...state,
    setEnabled: setLiveAtmosphereEnabled,
    setCityId: setLiveAtmosphereCity,
    setPhaseOverride: setLiveAtmospherePhaseOverride,
    setSyncWorldRadio: setLiveAtmosphereSyncWorldRadio,
  };
}

/** Resets runtime listeners and state between unit tests. */
export function resetLiveAtmosphereForTest(now: Date = new Date()): void {
  cleanupRuntime?.();
  cleanupRuntime = undefined;
  worldRadioStation = null;
  currentPreferences = DEFAULT_PREFERENCES;
  currentState = computeState(currentPreferences, null, now);
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.atmosphere;
    delete document.documentElement.dataset.atmospherePhase;
    delete document.documentElement.dataset.atmosphereSource;
  }
  for (const listener of listeners) listener();
}
