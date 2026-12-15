import { normalizeWorldRadioPlaceName } from "./catalog";
import type {
  CanonicalWorldRadioGlobeTheme,
  CanonicalWorldRadioLanguageFilterMode,
  ExportedWorldRadioEnvelope,
  ExportedWorldRadioPreferences,
  ExportedWorldRadioStation,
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
export const MAX_IMPORTED_WORLD_RADIO_BYTES = 512 * 1024;

const VALID_AUTO_ROAM = new Set<WorldRadioAutoRoamMinutes>([0, 15, 30, 60]);

export function toCanonicalGlobeTheme(
  theme: WorldRadioGlobeThemePreference,
): CanonicalWorldRadioGlobeTheme {
  switch (theme) {
    case "auto":
      return "auto";
    case "dotscape-glass":
      return "dotscape_glass";
    case "porcelain-ink":
      return "porcelain_ink";
    default:
      return "nocturne_brass";
  }
}

export function parseGlobeThemePreference(
  raw: unknown,
): WorldRadioGlobeThemePreference | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toLowerCase()) {
    case "auto":
      return "auto";
    case "nocturne-brass":
    case "nocturne_brass":
      return "nocturne-brass";
    case "dotscape-glass":
    case "dotscape_glass":
      return "dotscape-glass";
    case "porcelain-ink":
    case "porcelain_ink":
      return "porcelain-ink";
    default:
      return null;
  }
}

export function toCanonicalLanguageFilterMode(
  mode: WorldRadioLanguageFilterMode,
): CanonicalWorldRadioLanguageFilterMode {
  switch (mode) {
    case "learn":
      return "whitelist";
    case "all":
      return "all";
    default:
      return "skip_known";
  }
}

export function parseLanguageFilterMode(
  raw: unknown,
): WorldRadioLanguageFilterMode | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toLowerCase()) {
    case "skip-known":
    case "skip_known":
      return "skip-known";
    case "learn":
    case "whitelist":
      return "learn";
    case "all":
      return "all";
    default:
      return null;
  }
}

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSafeStreamUrl(url: string, requireHttps = false): boolean {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname) return false;
    if (requireHttps) return parsed.protocol === "https:";
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function firstStringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return "";
}

function normalizeStationBase(
  raw: unknown,
  requireHttps = false,
): WorldRadioStation | null {
  if (!isPlainObject(raw)) return null;
  const r = raw;
  const id = firstStringField(r, ["station_uuid", "id"]).slice(0, 128);
  const name = firstStringField(r, ["name"]).slice(0, 160);
  const url = firstStringField(r, ["stream_url", "url"]).slice(0, 2048);
  if (!id || !name || !url || !isSafeStreamUrl(url, requireHttps)) return null;
  const rawCountry = firstStringField(r, ["country_code", "countryCode"]);
  const cc = /^[A-Z]{2}$/iu.test(rawCountry) ? rawCountry.toUpperCase() : "XX";
  const city = firstStringField(r, ["city"]).slice(0, 120) || cc;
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
  const httpsReady = url.toLowerCase().startsWith("https://");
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
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  for (const item of raw) {
    const base = normalizeStationBase(item, false);
    if (!base) continue;
    const idKey = base.id.toLowerCase();
    const urlKey = base.url.toLowerCase();
    if (seenIds.has(idKey) || seenUrls.has(urlKey)) continue;
    seenIds.add(idKey);
    seenUrls.add(urlKey);
    const rec = item as Record<string, unknown>;
    const savedAtRaw =
      typeof rec.saved_at_ms === "number" ? rec.saved_at_ms : rec.savedAtMs;
    const savedAtMs =
      typeof savedAtRaw === "number" &&
      Number.isFinite(savedAtRaw) &&
      savedAtRaw > 0
        ? Math.round(savedAtRaw)
        : Date.now();
    out.push({
      id: base.id,
      name: base.name,
      url: base.url,
      countryCode: base.countryCode,
      city: normalizeWorldRadioPlaceName(base.city, base.countryCode),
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

function normalizeCustomStations(
  raw: unknown,
  requireHttps = false,
): WorldRadioStation[] {
  if (!Array.isArray(raw)) return [];
  const out: WorldRadioStation[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  for (const item of raw) {
    const base = normalizeStationBase(item, requireHttps);
    if (!base) continue;
    const idKey = base.id.toLowerCase();
    const urlKey = base.url.toLowerCase();
    if (seenIds.has(idKey) || seenUrls.has(urlKey)) continue;
    seenIds.add(idKey);
    seenUrls.add(urlKey);
    out.push({ ...base, custom: true });
    if (out.length >= MAX_CUSTOM_STATIONS) break;
  }
  return out;
}

function toExportedStation(
  station: WorldRadioStation | WorldRadioFavoriteStation,
): ExportedWorldRadioStation {
  const savedAtMs =
    "savedAtMs" in station &&
    typeof station.savedAtMs === "number" &&
    Number.isFinite(station.savedAtMs) &&
    station.savedAtMs > 0
      ? Math.round(station.savedAtMs)
      : undefined;
  return {
    station_uuid: station.id,
    name: station.name,
    stream_url: station.url,
    country_code: station.countryCode,
    city: station.city,
    lat: station.lat,
    lon: station.lon,
    https_ready: station.url.toLowerCase().startsWith("https://"),
    ...(station.languages.length > 0 ? { languages: station.languages } : {}),
    ...(station.tags.length > 0 ? { tags: station.tags } : {}),
    ...(station.bitrate > 0 ? { bitrate: station.bitrate } : {}),
    ...(station.codec ? { codec: station.codec } : {}),
    ...(savedAtMs !== undefined ? { saved_at_ms: savedAtMs } : {}),
  };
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
      parseGlobeThemePreference(parsed.globeTheme) ?? fallback.globeTheme;
    const languageFilterMode: WorldRadioLanguageFilterMode =
      parseLanguageFilterMode(parsed.languageFilterMode) ??
      fallback.languageFilterMode;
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
 * Exports strictly non-secret World Radio preferences (<= 16 KiB) using the
 * canonical cross-platform snake_case Schema v2 contract shared with Mobile Go.
 */
export function exportWorldRadioPreferences(
  accountId?: string,
): ExportedWorldRadioPreferences | undefined {
  if (!hasStoredWorldRadioPreferences(accountId)) return undefined;
  const prefs = readWorldRadioPreferences(accountId);
  let favorites = prefs.favorites
    .slice(0, MAX_FAVORITE_STATIONS)
    .map(toExportedStation);
  let customStations = prefs.customStations
    .filter((st) => isSafeStreamUrl(st.url, true))
    .slice(0, MAX_CUSTOM_STATIONS)
    .map(toExportedStation);

  const buildPayload = (
    favs: readonly ExportedWorldRadioStation[],
    customs: readonly ExportedWorldRadioStation[],
  ): ExportedWorldRadioPreferences => ({
    schema_version: 2,
    favorites: favs,
    explored_countries: prefs.exploredCountries.slice(0, 250),
    skip_known_languages: prefs.skipKnownLanguages.slice(0, 16),
    language_filter_mode: toCanonicalLanguageFilterMode(
      prefs.languageFilterMode,
    ),
    whitelist_languages: prefs.learnLanguages.slice(0, 16),
    globe_theme: toCanonicalGlobeTheme(prefs.globeTheme),
    auto_roam_minutes: prefs.autoRoamMinutes,
    total_listen_minutes: prefs.totalMinutes,
    custom_stations: customs,
  });

  // Trim favorites, then custom stations if serialized JSON ever exceeds 16 KiB.
  let payload = buildPayload(favorites, customStations);
  while (
    (favorites.length > 0 || customStations.length > 0) &&
    new TextEncoder().encode(JSON.stringify(payload)).byteLength >
      MAX_EXPORTED_WORLD_RADIO_BYTES
  ) {
    if (favorites.length > 0) {
      favorites = favorites.slice(0, Math.max(0, favorites.length - 10));
    } else {
      customStations = customStations.slice(
        0,
        Math.max(0, customStations.length - 10),
      );
    }
    payload = buildPayload(favorites, customStations);
  }
  return payload;
}

/**
 * Exports the standalone portable Schema v2 envelope
 * `{ schema_version: 2, client_preferences: { world_radio: ... } }` directly
 * compatible with Mobile `worldRadio.importPreferences`.
 */
export function exportWorldRadioPreferencesEnvelope(
  accountId?: string,
): ExportedWorldRadioEnvelope | undefined {
  const worldRadio = exportWorldRadioPreferences(accountId);
  if (!worldRadio) return undefined;
  return {
    schema_version: 2,
    client_preferences: {
      world_radio: worldRadio,
    },
  };
}

function unwrapWorldRadioImportRecord(
  raw: unknown,
): Record<string, unknown> | null {
  let root: unknown = raw;
  if (typeof root === "string") {
    const trimmed = root.trim();
    if (!trimmed) return null;
    if (
      new TextEncoder().encode(trimmed).byteLength >
      MAX_IMPORTED_WORLD_RADIO_BYTES
    ) {
      return null;
    }
    try {
      root = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(root)) return null;
  const serializedSize = new TextEncoder().encode(
    JSON.stringify(root),
  ).byteLength;
  if (serializedSize > MAX_IMPORTED_WORLD_RADIO_BYTES) {
    return null;
  }
  if ("client_preferences" in root) {
    const cp = root.client_preferences;
    if (!isPlainObject(cp)) return null;
    const wr = cp.world_radio;
    return isPlainObject(wr) ? wr : null;
  }
  if ("world_radio" in root) {
    const wr = root.world_radio;
    return isPlainObject(wr) ? wr : null;
  }
  return root;
}

function firstPresentKey(
  record: Record<string, unknown>,
  keys: readonly string[],
): { readonly present: boolean; readonly value: unknown } {
  for (const key of keys) {
    if (key in record && record[key] !== undefined && record[key] !== null) {
      return { present: true, value: record[key] };
    }
  }
  return { present: false, value: undefined };
}

/**
 * Safely merges imported World Radio preferences into local account-scoped
 * storage, accepting canonical Schema v2 envelopes (`client_preferences.world_radio`),
 * `{ world_radio }` wrappers, and direct objects in both canonical snake_case
 * and legacy Web v1 camelCase. Rejects malformed or unrecognized payloads without
 * mutating existing favorites or explored footprint.
 */
export function importWorldRadioPreferences(
  accountId: string | undefined,
  raw: unknown,
): boolean {
  const record = unwrapWorldRadioImportRecord(raw);
  if (!record) return false;

  let recognizedValidFields = 0;

  const favField = firstPresentKey(record, ["favorites"]);
  let importedFavorites: WorldRadioFavoriteStation[] = [];
  if (favField.present) {
    if (!Array.isArray(favField.value)) return false;
    importedFavorites = normalizeFavorites(favField.value);
    if (favField.value.length > 0 && importedFavorites.length === 0) {
      return false;
    }
    recognizedValidFields += 1;
  }

  const customField = firstPresentKey(record, [
    "custom_stations",
    "customStations",
  ]);
  let importedCustomStations: WorldRadioStation[] = [];
  if (customField.present) {
    if (!Array.isArray(customField.value)) return false;
    importedCustomStations = normalizeCustomStations(customField.value, true);
    if (customField.value.length > 0 && importedCustomStations.length === 0) {
      return false;
    }
    recognizedValidFields += 1;
  }

  const countriesField = firstPresentKey(record, [
    "explored_countries",
    "exploredCountries",
  ]);
  let importedCountries: string[] = [];
  if (countriesField.present) {
    if (!Array.isArray(countriesField.value)) return false;
    importedCountries = normalizeIsoList(countriesField.value, 250, true);
    recognizedValidFields += 1;
  }

  const skipField = firstPresentKey(record, [
    "skip_known_languages",
    "skipKnownLanguages",
  ]);
  let importedSkipKnown: string[] | null = null;
  if (skipField.present) {
    if (!Array.isArray(skipField.value)) return false;
    const normalized = normalizeIsoList(skipField.value, 16, false);
    if (normalized.length > 0) {
      importedSkipKnown = normalized;
      recognizedValidFields += 1;
    }
  }

  const modeField = firstPresentKey(record, [
    "language_filter_mode",
    "languageFilterMode",
  ]);
  let importedFilterMode: WorldRadioLanguageFilterMode | null = null;
  if (modeField.present) {
    const parsedMode = parseLanguageFilterMode(modeField.value);
    if (!parsedMode) return false;
    importedFilterMode = parsedMode;
    recognizedValidFields += 1;
  }

  const learnField = firstPresentKey(record, [
    "whitelist_languages",
    "whitelistLanguages",
    "learn_languages",
    "learnLanguages",
  ]);
  let importedLearnLanguages: string[] | null = null;
  if (learnField.present) {
    if (!Array.isArray(learnField.value)) return false;
    importedLearnLanguages = normalizeIsoList(learnField.value, 16, false);
    recognizedValidFields += 1;
  }

  const themeField = firstPresentKey(record, ["globe_theme", "globeTheme"]);
  let importedGlobeTheme: WorldRadioGlobeThemePreference | null = null;
  if (themeField.present) {
    const parsedTheme = parseGlobeThemePreference(themeField.value);
    if (!parsedTheme) return false;
    importedGlobeTheme = parsedTheme;
    recognizedValidFields += 1;
  }

  const roamField = firstPresentKey(record, [
    "auto_roam_minutes",
    "autoRoamMinutes",
  ]);
  let importedAutoRoam: WorldRadioAutoRoamMinutes | null = null;
  if (roamField.present) {
    if (
      typeof roamField.value !== "number" ||
      !Number.isFinite(roamField.value)
    ) {
      return false;
    }
    const rounded = Math.round(roamField.value) as WorldRadioAutoRoamMinutes;
    importedAutoRoam = VALID_AUTO_ROAM.has(rounded) ? rounded : 0;
    recognizedValidFields += 1;
  }

  const minutesField = firstPresentKey(record, [
    "total_listen_minutes",
    "totalMinutes",
    "total_minutes",
  ]);
  let importedMinutes: number | null = null;
  if (minutesField.present) {
    if (
      typeof minutesField.value !== "number" ||
      !Number.isFinite(minutesField.value) ||
      minutesField.value < 0
    ) {
      return false;
    }
    importedMinutes = Math.round(minutesField.value);
    recognizedValidFields += 1;
  }

  if (recognizedValidFields === 0) {
    return false;
  }

  const existing = readWorldRadioPreferences(accountId);

  const mergedFavMap = new Map<string, WorldRadioFavoriteStation>();
  const seenFavUrls = new Set<string>();
  for (const fav of existing.favorites) {
    mergedFavMap.set(fav.id.toLowerCase(), fav);
    seenFavUrls.add(fav.url.toLowerCase());
  }
  for (const fav of importedFavorites) {
    const idKey = fav.id.toLowerCase();
    const urlKey = fav.url.toLowerCase();
    if (!mergedFavMap.has(idKey) && seenFavUrls.has(urlKey)) continue;
    mergedFavMap.set(idKey, fav);
    seenFavUrls.add(urlKey);
  }
  const favorites = [...mergedFavMap.values()].slice(0, MAX_FAVORITE_STATIONS);

  const mergedCustomMap = new Map<string, WorldRadioStation>();
  const seenCustomUrls = new Set<string>();
  for (const st of existing.customStations) {
    mergedCustomMap.set(st.id.toLowerCase(), st);
    seenCustomUrls.add(st.url.toLowerCase());
  }
  for (const st of importedCustomStations) {
    const idKey = st.id.toLowerCase();
    const urlKey = st.url.toLowerCase();
    if (!mergedCustomMap.has(idKey) && seenCustomUrls.has(urlKey)) continue;
    mergedCustomMap.set(idKey, { ...st, custom: true });
    seenCustomUrls.add(urlKey);
  }
  const customStations = [...mergedCustomMap.values()].slice(
    0,
    MAX_CUSTOM_STATIONS,
  );

  const exploredCountries = normalizeIsoList(
    [...existing.exploredCountries, ...importedCountries],
    250,
    true,
  );

  writeWorldRadioPreferences(accountId, {
    ...existing,
    favorites,
    customStations,
    exploredCountries,
    skipKnownLanguages: importedSkipKnown ?? existing.skipKnownLanguages,
    languageFilterMode: importedFilterMode ?? existing.languageFilterMode,
    learnLanguages: importedLearnLanguages ?? existing.learnLanguages,
    globeTheme: importedGlobeTheme ?? existing.globeTheme,
    autoRoamMinutes: importedAutoRoam ?? existing.autoRoamMinutes,
    totalMinutes:
      importedMinutes !== null
        ? Math.max(existing.totalMinutes, importedMinutes)
        : existing.totalMinutes,
  });
  return true;
}
