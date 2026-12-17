import type { WorldRadioSolarPhase, WorldRadioStation } from "./types";

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const EARTH_RADIUS_KM = 6_371;

export interface SubsolarPoint {
  readonly lat: number;
  readonly lon: number;
}

export interface LocalClockEstimate {
  readonly hhmm: string;
  readonly hour: number;
  readonly minute: number;
  readonly utcOffsetHours: number;
}

/**
 * Computes the approximate astronomical subsolar point (latitude, longitude in
 * degrees) strictly offline from UTC time. Accurate to ~0.3 degrees, more than
 * sufficient for the real-time globe day/night terminator.
 */
export function computeSubsolarPoint(now: Date = new Date()): SubsolarPoint {
  const startOfYear = Date.UTC(now.getUTCFullYear(), 0, 1);
  const dayOfYear = (now.getTime() - startOfYear) / 86_400_000 + 1;
  const fractionalYear = ((2 * Math.PI) / 365.2422) * (dayOfYear - 1);

  // Solar declination in degrees (Spencer's formula).
  const declRad =
    0.006918 -
    0.399912 * Math.cos(fractionalYear) +
    0.070257 * Math.sin(fractionalYear) -
    0.006758 * Math.cos(2 * fractionalYear) +
    0.000907 * Math.sin(2 * fractionalYear) -
    0.002697 * Math.cos(3 * fractionalYear) +
    0.00148 * Math.sin(3 * fractionalYear);
  const lat = declRad * RAD_TO_DEG;

  // Equation of time in minutes.
  const eqTimeMin =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(fractionalYear) -
      0.032077 * Math.sin(fractionalYear) -
      0.014615 * Math.cos(2 * fractionalYear) -
      0.040849 * Math.sin(2 * fractionalYear));

  const utcMinutes =
    now.getUTCHours() * 60 + now.getUTCMinutes() + now.getUTCSeconds() / 60;
  let lon = 180 - (utcMinutes + eqTimeMin) / 4;
  lon = ((((lon + 180) % 360) + 360) % 360) - 180;
  return { lat, lon };
}

/**
 * Computes the solar elevation angle (degrees above horizon) at a given
 * latitude/longitude for offline day/night/dawn/dusk phase rendering.
 */
export function computeSolarElevationDeg(
  lat: number,
  lon: number,
  now: Date = new Date(),
): number {
  const sun = computeSubsolarPoint(now);
  const lat1 = lat * DEG_TO_RAD;
  const lat2 = sun.lat * DEG_TO_RAD;
  const dLon = (lon - sun.lon) * DEG_TO_RAD;
  const sinAlt =
    Math.sin(lat1) * Math.sin(lat2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return Math.asin(Math.max(-1, Math.min(1, sinAlt))) * RAD_TO_DEG;
}

/**
 * Estimates the local clock from longitude (15 degrees per hour) strictly
 * offline with zero network calls or heavy timezone tables.
 */
export function estimateLocalTime(
  lon: number,
  now: Date = new Date(),
): LocalClockEstimate {
  const utcOffsetHours = Math.max(-12, Math.min(14, Math.round(lon / 15)));
  const utcTotalMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const shifted =
    (((utcTotalMinutes + utcOffsetHours * 60) % 1_440) + 1_440) % 1_440;
  const hour = Math.floor(shifted / 60);
  const minute = shifted % 60;
  return {
    hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    hour,
    minute,
    utcOffsetHours,
  };
}

export function computeSolarPhase(
  lat: number,
  lon: number,
  now: Date = new Date(),
): WorldRadioSolarPhase {
  const elev = computeSolarElevationDeg(lat, lon, now);
  if (elev >= 8) return "day";
  if (elev <= -8) return "night";
  const local = estimateLocalTime(lon, now);
  return local.hour < 12 ? "dawn" : "dusk";
}

export function formatCoordinates(lat: number, lon: number): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(2)}\u00b0${ns} ${Math.abs(lon).toFixed(2)}\u00b0${ew}`;
}

export function angularDistanceDeg(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const dPhi = (lat2 - lat1) * DEG_TO_RAD;
  const dLambda = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dPhi / 2) ** 2 +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return c * RAD_TO_DEG;
}

export function haversineKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  return (
    angularDistanceDeg(lat1, lon1, lat2, lon2) * DEG_TO_RAD * EARTH_RADIUS_KM
  );
}

export function findNearestStation(
  stations: readonly WorldRadioStation[],
  targetLat: number,
  targetLon: number,
  maxAngularDeg = 180,
): WorldRadioStation | null {
  let best: WorldRadioStation | null = null;
  let bestDist = maxAngularDeg;
  for (const station of stations) {
    const dist = angularDistanceDeg(
      targetLat,
      targetLon,
      station.lat,
      station.lon,
    );
    if (dist < bestDist) {
      bestDist = dist;
      best = station;
    }
  }
  return best;
}

/** Maps a WMO Open-Meteo weather code to a concise semantic condition key. */
export type WeatherConditionKey =
  | "clear"
  | "cloudy"
  | "fog"
  | "drizzle"
  | "rain"
  | "snow"
  | "storm";

export function classifyWmoWeatherCode(code: number): WeatherConditionKey {
  if (code === 0 || code === 1) return "clear";
  if (code === 2 || code === 3) return "cloudy";
  if (code === 45 || code === 48) return "fog";
  if (code >= 51 && code <= 57) return "drizzle";
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if (code >= 95) return "storm";
  return "cloudy";
}

/**
 * ISO 3166-1 numeric M49 code (as used by world-atlas/countries-110m.json) to
 * ISO 3166-1 alpha-2 code for direct click-on-country globe locking.
 */
export const NUMERIC_ISO_TO_ALPHA2: Readonly<Record<string, string>> = {
  "004": "AF",
  "008": "AL",
  "012": "DZ",
  "024": "AO",
  "032": "AR",
  "036": "AU",
  "040": "AT",
  "044": "BS",
  "050": "BD",
  "051": "AM",
  "056": "BE",
  "064": "BT",
  "068": "BO",
  "070": "BA",
  "072": "BW",
  "076": "BR",
  "084": "BZ",
  "090": "SB",
  "096": "BN",
  "100": "BG",
  "104": "MM",
  "108": "BI",
  "112": "BY",
  "116": "KH",
  "120": "CM",
  "124": "CA",
  "140": "CF",
  "144": "LK",
  "148": "TD",
  "152": "CL",
  "156": "CN",
  "158": "TW",
  "170": "CO",
  "178": "CG",
  "180": "CD",
  "188": "CR",
  "191": "HR",
  "192": "CU",
  "196": "CY",
  "203": "CZ",
  "204": "BJ",
  "208": "DK",
  "214": "DO",
  "218": "EC",
  "222": "SV",
  "226": "GQ",
  "231": "ET",
  "232": "ER",
  "233": "EE",
  "238": "FK",
  "242": "FJ",
  "246": "FI",
  "250": "FR",
  "260": "TF",
  "262": "DJ",
  "266": "GA",
  "268": "GE",
  "270": "GM",
  "275": "PS",
  "276": "DE",
  "288": "GH",
  "300": "GR",
  "304": "GL",
  "320": "GT",
  "324": "GN",
  "328": "GY",
  "332": "HT",
  "340": "HN",
  "348": "HU",
  "352": "IS",
  "356": "IN",
  "360": "ID",
  "364": "IR",
  "368": "IQ",
  "372": "IE",
  "376": "IL",
  "380": "IT",
  "384": "CI",
  "388": "JM",
  "392": "JP",
  "398": "KZ",
  "400": "JO",
  "404": "KE",
  "408": "KP",
  "410": "KR",
  "414": "KW",
  "417": "KG",
  "418": "LA",
  "422": "LB",
  "426": "LS",
  "428": "LV",
  "430": "LR",
  "434": "LY",
  "440": "LT",
  "442": "LU",
  "450": "MG",
  "454": "MW",
  "458": "MY",
  "466": "ML",
  "478": "MR",
  "484": "MX",
  "496": "MN",
  "498": "MD",
  "499": "ME",
  "504": "MA",
  "508": "MZ",
  "512": "OM",
  "516": "NA",
  "524": "NP",
  "528": "NL",
  "540": "NC",
  "548": "VU",
  "554": "NZ",
  "558": "NI",
  "562": "NE",
  "566": "NG",
  "578": "NO",
  "586": "PK",
  "591": "PA",
  "598": "PG",
  "600": "PY",
  "604": "PE",
  "608": "PH",
  "616": "PL",
  "620": "PT",
  "624": "GW",
  "626": "TL",
  "630": "PR",
  "634": "QA",
  "642": "RO",
  "643": "RU",
  "646": "RW",
  "682": "SA",
  "686": "SN",
  "688": "RS",
  "694": "SL",
  "702": "SG",
  "703": "SK",
  "704": "VN",
  "705": "SI",
  "706": "SO",
  "710": "ZA",
  "716": "ZW",
  "724": "ES",
  "728": "SS",
  "729": "SD",
  "732": "EH",
  "740": "SR",
  "748": "SZ",
  "752": "SE",
  "756": "CH",
  "760": "SY",
  "762": "TJ",
  "764": "TH",
  "768": "TG",
  "780": "TT",
  "784": "AE",
  "788": "TN",
  "792": "TR",
  "795": "TM",
  "800": "UG",
  "804": "UA",
  "807": "MK",
  "818": "EG",
  "826": "GB",
  "834": "TZ",
  "840": "US",
  "854": "BF",
  "858": "UY",
  "860": "UZ",
  "862": "VE",
  "887": "YE",
  "894": "ZM",
};

export function numericIsoToAlpha2(
  id: string | number | undefined,
): string | null {
  if (id === undefined || id === null) return null;
  const padded = String(id).padStart(3, "0");
  return NUMERIC_ISO_TO_ALPHA2[padded] ?? null;
}

const displayNamesCache = new Map<string, Intl.DisplayNames | null>();

export function formatCountryName(countryCode: string, locale = "en"): string {
  const code = countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/u.test(code)) return code || "Unknown";
  if (typeof Intl === "undefined" || typeof Intl.DisplayNames !== "function") {
    return code;
  }
  let resolver = displayNamesCache.get(locale);
  if (resolver === undefined) {
    try {
      resolver = new Intl.DisplayNames([locale], { type: "region" });
    } catch {
      resolver = null;
    }
    displayNamesCache.set(locale, resolver);
  }
  try {
    return resolver?.of(code) || code;
  } catch {
    return code;
  }
}

/**
 * Formats a station's primary place label for display in `locale`.
 * Missing-city catalog entries often fall back to the ISO country code or the
 * English country name (e.g. "JP", "Japan", "Chile", "United Kingdom",
 * "The Netherlands"); resolve those to the localized country name so headings
 * never mix English and localized country labels.
 */
export function formatWorldRadioCityLabel(
  station: Pick<WorldRadioStation, "city" | "countryCode">,
  locale = "en",
): string {
  const rawCity = typeof station.city === "string" ? station.city.trim() : "";
  const code =
    typeof station.countryCode === "string"
      ? station.countryCode.trim().toUpperCase()
      : "";
  const localizedCountry = code ? formatCountryName(code, locale) : "";
  if (!rawCity) {
    return localizedCountry || code;
  }
  if (!code) {
    return rawCity;
  }
  const normalizedCity = rawCity.toLowerCase();
  const normalizedWithoutThe = normalizedCity.replace(/^the\s+/u, "");
  const englishCountry = formatCountryName(code, "en").trim().toLowerCase();
  const localizedLower = localizedCountry.trim().toLowerCase();
  if (
    normalizedCity === code.toLowerCase() ||
    normalizedCity === englishCountry ||
    normalizedWithoutThe === englishCountry ||
    normalizedCity === localizedLower
  ) {
    return localizedCountry;
  }
  return rawCity;
}

export function formatLanguageName(langCode: string, locale = "en"): string {
  const code = langCode.trim().toLowerCase();
  if (!/^[a-z]{2,3}$/u.test(code)) return code.toUpperCase();
  const key = `lang:${locale}`;
  let resolver = displayNamesCache.get(key);
  if (resolver === undefined) {
    try {
      resolver = new Intl.DisplayNames([locale], { type: "language" });
    } catch {
      resolver = null;
    }
    displayNamesCache.set(key, resolver);
  }
  try {
    return resolver?.of(code) || code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}
