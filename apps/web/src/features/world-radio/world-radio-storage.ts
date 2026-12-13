import type {
  ExportedWorldRadioPreferences,
  WorldRadioAutoRoamMinutes,
  WorldRadioFavoriteStation,
  WorldRadioGlobeThemePreference,
  WorldRadioLanguageFilterMode,
  WorldRadioPersistedPreferences,
  WorldRadioSourceMode,
  WorldRadioStation,
} from "./types";

export const WORLD_RADIO_STORAGE_PREFIX = "linger.world-radio.v1:";
export const MAX_FAVORITE_STATIONS = 200;
export const MAX_CUSTOM_STATIONS = 200;
export const MAX_EXPORTED_WORLD_RADIO_BYTES = 16 * 1024;

const VALID_GLOBE_THEMES = new Set<WorldRadioGlobeThemePreference>([
  "auto",
  "nocturne-brass",
  "dotscape-glass",
  "porcelain-ink",
]);

const VALID_LANGUAGE_MODES = new Set<WorldRadioLanguageFilterMode>([
  "skip-known",
  "learn",
  "all",
]);

const VALID_AUTO_ROAM = new Set<WorldRadioAutoRoamMinutes>([0, 15, 30, 60]);

export function worldRadioStorageKey(accountId?: string): string {
  const scope = accountId?.trim() || "default";
  return `${WORLD_RADIO_STORAGE_PREFIX}${scope}`;
}

export function defaultKnownLanguagesForLocale(locale?: string): string[] {
  const base = (locale ?? "").trim().toLowerCase().split("-")[0];
  if (base === "zh") return ["zh", "en"];
  if (base && /^[a-z]{2}$/u.test(base) && base !== "en") {
    return [base, "en"];
  }
  return ["en", "zh"];
}

export function createDefaultWorldRadioPreferences(
  locale?: string,
): WorldRadioPersistedPreferences {
  return {
    version: 1,
    sourceMode: "world-radio",
    globeTheme: "auto",
    languageFilterMode: "skip-known",
    skipKnownLanguages: defaultKnownLanguagesForLocale(locale),
    learnLanguages: [],
    countryLock: null,
    autoRoamMinutes: 0,
    weatherEnabled: false,
    duckFactor: 0.2,
    favorites: [],
    customStations: [],
    exploredCountries: [],
    totalMinutes: 0,
    lastStationId: null,
  };
}

function normalizeIsoList(
  raw: unknown,
  maxLen: number,
  upper: boolean,
): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = upper
      ? item.trim().toUpperCase()
      : item.trim().toLowerCase();
    if (!/^[a-z]{2}$/iu.test(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxLen) break;
  }
  return out;
}

function isSafeStreamUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function normalizeStationBase(raw: unknown): WorldRadioStation | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim().slice(0, 64) : "";
  const name = typeof r.name === "string" ? r.name.trim().slice(0, 80) : "";
  const url = typeof r.url === "string" ? r.url.trim().slice(0, 512) : "";
  if (!id || !name || !url || !isSafeStreamUrl(url)) return null;
  const cc =
    typeof r.countryCode === "string" &&
    /^[A-Z]{2}$/iu.test(r.countryCode.trim())
      ? r.countryCode.trim().toUpperCase()
      : "XX";
  const city =
    typeof r.city === "string" && r.city.trim()
      ? r.city.trim().slice(0, 64)
      : cc;
  const lat =
    typeof r.lat === "number" && Number.isFinite(r.lat)
      ? Math.max(-85, Math.min(85, r.lat))
      : 0;
  const lon =
    typeof r.lon === "number" && Number.isFinite(r.lon)
      ? Math.max(-180, Math.min(180, r.lon))
      : 0;
  const bitrate =
    typeof r.bitrate === "number" && Number.isFinite(r.bitrate) && r.bitrate > 0
      ? Math.min(512, Math.round(r.bitrate))
      : 128;
  const codec =
    typeof r.codec === "string" && r.codec.trim()
      ? r.codec.trim().toUpperCase().slice(0, 12)
      : "MP3";
  const languages = normalizeIsoList(r.languages, 4, false);
  const tags = Array.isArray(r.tags)
    ? r.tags
        .filter(
          (t): t is string => typeof t === "string" && t.trim().length > 0,
        )
        .map((t) => t.trim().toLowerCase().slice(0, 24))
        .slice(0, 5)
    : [];
  const httpsReady = url.startsWith("https://");
  return {
    id,
    name,
    url,
    countryCode: cc,
    city,
    lat,
    lon,
    languages,
    tags,
    bitrate,
    codec,
    httpsReady,
    ...(r.custom === true ? { custom: true } : {}),
  };
}

function normalizeFavorites(raw: unknown): WorldRadioFavoriteStation[] {
  if (!Array.isArray(raw)) return [];
  const out: WorldRadioFavoriteStation[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const base = normalizeStationBase(item);
    if (!base || seen.has(base.id)) continue;
    seen.add(base.id);
    const savedAtRaw = (item as Record<string, unknown>).savedAtMs;
    const savedAtMs =
      typeof savedAtRaw === "number" && Number.isFinite(savedAtRaw)
        ? savedAtRaw
        : Date.now();
    out.push({
      id: base.id,
      name: base.name,
      url: base.url,
      countryCode: base.countryCode,
      city: base.city,
      lat: base.lat,
      lon: base.lon,
      languages: base.languages,
      tags: base.tags,
      bitrate: base.bitrate,
      codec: base.codec,
      httpsReady: base.httpsReady,
      savedAtMs,
    });
    if (out.length >= MAX_FAVORITE_STATIONS) break;
  }
  return out;
}

function normalizeCustomStations(raw: unknown): WorldRadioStation[] {
  if (!Array.isArray(raw)) return [];
  const out: WorldRadioStation[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const base = normalizeStationBase(item);
    if (!base || seen.has(base.id)) continue;
    seen.add(base.id);
    out.push({ ...base, custom: true });
    if (out.length >= MAX_CUSTOM_STATIONS) break;
  }
  return out;
}

export function readWorldRadioPreferences(
  accountId?: string,
  locale?: string,
): WorldRadioPersistedPreferences {
  const fallback = createDefaultWorldRadioPreferences(locale);
  if (typeof window === "undefined") return fallback;
  try {
    const rawText = window.localStorage.getItem(
      worldRadioStorageKey(accountId),
    );
    if (!rawText) return fallback;
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return fallback;

    const sourceMode: WorldRadioSourceMode =
      parsed.sourceMode === "local-ambient" ? "local-ambient" : "world-radio";
    const globeTheme: WorldRadioGlobeThemePreference =
      typeof parsed.globeTheme === "string" &&
      VALID_GLOBE_THEMES.has(
        parsed.globeTheme as WorldRadioGlobeThemePreference,
      )
        ? (parsed.globeTheme as WorldRadioGlobeThemePreference)
        : fallback.globeTheme;
    const languageFilterMode: WorldRadioLanguageFilterMode =
      typeof parsed.languageFilterMode === "string" &&
      VALID_LANGUAGE_MODES.has(
        parsed.languageFilterMode as WorldRadioLanguageFilterMode,
      )
        ? (parsed.languageFilterMode as WorldRadioLanguageFilterMode)
        : fallback.languageFilterMode;
    const autoRoamMinutes: WorldRadioAutoRoamMinutes =
      typeof parsed.autoRoamMinutes === "number" &&
      VALID_AUTO_ROAM.has(parsed.autoRoamMinutes as WorldRadioAutoRoamMinutes)
        ? (parsed.autoRoamMinutes as WorldRadioAutoRoamMinutes)
        : 0;
    const skipKnownLanguages = Array.isArray(parsed.skipKnownLanguages)
      ? normalizeIsoList(parsed.skipKnownLanguages, 16, false)
      : fallback.skipKnownLanguages;
    const learnLanguages = normalizeIsoList(parsed.learnLanguages, 16, false);
    const countryLock =
      typeof parsed.countryLock === "string" &&
      /^[A-Z]{2}$/u.test(parsed.countryLock)
        ? parsed.countryLock
        : null;
    const duckFactor =
      typeof parsed.duckFactor === "number" &&
      Number.isFinite(parsed.duckFactor)
        ? Math.max(0.05, Math.min(0.8, parsed.duckFactor))
        : 0.2;
    const totalMinutes =
      typeof parsed.totalMinutes === "number" &&
      Number.isFinite(parsed.totalMinutes) &&
      parsed.totalMinutes >= 0
        ? Math.round(parsed.totalMinutes)
        : 0;

    return {
      version: 1,
      sourceMode,
      globeTheme,
      languageFilterMode,
      skipKnownLanguages,
      learnLanguages,
      countryLock,
      autoRoamMinutes,
      weatherEnabled: parsed.weatherEnabled === true,
      duckFactor,
      favorites: normalizeFavorites(parsed.favorites),
      customStations: normalizeCustomStations(parsed.customStations),
      exploredCountries: normalizeIsoList(parsed.exploredCountries, 250, true),
      totalMinutes,
      lastStationId:
        typeof parsed.lastStationId === "string" && parsed.lastStationId.trim()
          ? parsed.lastStationId.trim().slice(0, 64)
          : null,
    };
  } catch {
    return fallback;
  }
}

export function writeWorldRadioPreferences(
  accountId: string | undefined,
  prefs: WorldRadioPersistedPreferences,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      worldRadioStorageKey(accountId),
      JSON.stringify(prefs),
    );
  } catch {
    // Ignore storage quota / private-browsing failures cleanly.
  }
}

export function hasStoredWorldRadioPreferences(accountId?: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return (
      window.localStorage.getItem(worldRadioStorageKey(accountId)) !== null
    );
  } catch {
    return false;
  }
}

/**
 * Exports strictly non-secret World Radio preferences (<= 16 KiB) for inclusion
 * in Agent/Profile migration packages.
 */
export function exportWorldRadioPreferences(
  accountId?: string,
): ExportedWorldRadioPreferences | undefined {
  if (!hasStoredWorldRadioPreferences(accountId)) return undefined;
  const prefs = readWorldRadioPreferences(accountId);
  let favorites = prefs.favorites.slice(0, MAX_FAVORITE_STATIONS);
  const buildPayload = (
    favs: readonly WorldRadioFavoriteStation[],
  ): ExportedWorldRadioPreferences => ({
    favorites: favs,
    exploredCountries: prefs.exploredCountries.slice(0, 250),
    skipKnownLanguages: prefs.skipKnownLanguages.slice(0, 16),
    globeTheme: prefs.globeTheme,
    autoRoamMinutes: prefs.autoRoamMinutes,
    totalMinutes: prefs.totalMinutes,
  });

  // Trim favorites from oldest if serialized JSON ever exceeds 16 KiB.
  let payload = buildPayload(favorites);
  while (
    favorites.length > 0 &&
    new TextEncoder().encode(JSON.stringify(payload)).byteLength >
      MAX_EXPORTED_WORLD_RADIO_BYTES
  ) {
    favorites = favorites.slice(0, Math.max(0, favorites.length - 10));
    payload = buildPayload(favorites);
  }
  return payload;
}

/**
 * Safely merges imported World Radio preferences (schema v2.0) into local
 * account-scoped storage without clobbering custom stations or storing secrets.
 */
export function importWorldRadioPreferences(
  accountId: string | undefined,
  raw: unknown,
): boolean {
  if (!raw || typeof raw !== "object") return false;
  const serializedSize = new TextEncoder().encode(
    JSON.stringify(raw),
  ).byteLength;
  if (serializedSize > MAX_EXPORTED_WORLD_RADIO_BYTES * 2) {
    return false;
  }
  const record = raw as Record<string, unknown>;
  const existing = readWorldRadioPreferences(accountId);

  const importedFavorites = normalizeFavorites(record.favorites);
  const mergedFavMap = new Map<string, WorldRadioFavoriteStation>();
  for (const fav of existing.favorites) mergedFavMap.set(fav.id, fav);
  for (const fav of importedFavorites) mergedFavMap.set(fav.id, fav);
  const favorites = [...mergedFavMap.values()].slice(0, MAX_FAVORITE_STATIONS);

  const exploredCountries = normalizeIsoList(
    [
      ...existing.exploredCountries,
      ...(Array.isArray(record.exploredCountries)
        ? record.exploredCountries
        : []),
    ],
    250,
    true,
  );

  const skipKnownLanguages = Array.isArray(record.skipKnownLanguages)
    ? normalizeIsoList(record.skipKnownLanguages, 16, false)
    : existing.skipKnownLanguages;

  const globeTheme: WorldRadioGlobeThemePreference =
    typeof record.globeTheme === "string" &&
    VALID_GLOBE_THEMES.has(record.globeTheme as WorldRadioGlobeThemePreference)
      ? (record.globeTheme as WorldRadioGlobeThemePreference)
      : existing.globeTheme;

  const autoRoamMinutes: WorldRadioAutoRoamMinutes =
    typeof record.autoRoamMinutes === "number" &&
    VALID_AUTO_ROAM.has(record.autoRoamMinutes as WorldRadioAutoRoamMinutes)
      ? (record.autoRoamMinutes as WorldRadioAutoRoamMinutes)
      : existing.autoRoamMinutes;

  const importedMinutes =
    typeof record.totalMinutes === "number" &&
    Number.isFinite(record.totalMinutes) &&
    record.totalMinutes >= 0
      ? Math.round(record.totalMinutes)
      : 0;

  writeWorldRadioPreferences(accountId, {
    ...existing,
    favorites,
    exploredCountries,
    skipKnownLanguages,
    globeTheme,
    autoRoamMinutes,
    totalMinutes: Math.max(existing.totalMinutes, importedMinutes),
  });
  return true;
}
