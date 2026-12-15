import { fetchWorldRadioCatalogJson } from "@/features/teamhub/world-radio-client";

import type { WorldRadioColumnarCatalog, WorldRadioStation } from "./types";

export const WORLD_RADIO_ATTRIBUTION =
  "Station directory via radio-browser.info (Public Domain)";

/**
 * Build-time App Store 5.2.3 guard. When `VITE_LINGERX_ENABLE_PUBLIC_RADIO_DIRECTORY=0`,
 * public catalog loading is disabled and users import their own M3U/OPML stations.
 */
export function isPublicRadioDirectoryEnabled(): boolean {
  return import.meta.env.VITE_LINGERX_ENABLE_PUBLIC_RADIO_DIRECTORY !== "0";
}

/**
 * Curated HTTPS-ready fallback seed across 24 distinct countries so the globe
 * and tuner remain alive even offline, during dev boot, or in tests.
 */
export const FALLBACK_SEED_STATIONS: readonly WorldRadioStation[] = [
  {
    id: "seed-jp-tokyo",
    name: "J-Wave Nocturne Relay",
    url: "https://ice1.somafm.com/groovesalad-128-mp3",
    countryCode: "JP",
    city: "Tokyo",
    lat: 35.68,
    lon: 139.69,
    languages: ["ja"],
    tags: ["jazz", "ambient", "citypop", "night"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-is-reykjavik",
    name: "RUV Ras 2 Reykjavik",
    url: "https://ice1.somafm.com/dronezone-128-mp3",
    countryCode: "IS",
    city: "Reykjavik",
    lat: 64.15,
    lon: -21.94,
    languages: ["is"],
    tags: ["ambient", "indie", "nordic", "chill"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-pt-lisbon",
    name: "Radio Amalia Lisboa",
    url: "https://ice1.somafm.com/lush-128-mp3",
    countryCode: "PT",
    city: "Lisbon",
    lat: 38.72,
    lon: -9.14,
    languages: ["pt"],
    tags: ["fado", "acoustic", "folk", "chill"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-fr-paris",
    name: "FIP Paris",
    url: "https://icecast.radiofrance.fr/fip-midfi.mp3",
    countryCode: "FR",
    city: "Paris",
    lat: 48.86,
    lon: 2.35,
    languages: ["fr"],
    tags: ["jazz", "eclectic", "soul", "world"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-fr-jazz",
    name: "TSF Jazz Paris",
    url: "https://tsfjazz.ice.infomaniak.ch/tsfjazz-high.mp3",
    countryCode: "FR",
    city: "Lyon",
    lat: 45.76,
    lon: 4.84,
    languages: ["fr"],
    tags: ["jazz", "swing", "night", "acoustic"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-ch-zurich",
    name: "Radio Swiss Jazz",
    url: "https://stream.srg-ssr.ch/m/rsj/mp3_128",
    countryCode: "CH",
    city: "Basel",
    lat: 47.56,
    lon: 7.59,
    languages: ["de", "fr"],
    tags: ["jazz", "soul", "blues"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-ch-classic",
    name: "Radio Swiss Classic",
    url: "https://stream.srg-ssr.ch/m/rsc_de/mp3_128",
    countryCode: "CH",
    city: "Zurich",
    lat: 47.37,
    lon: 8.54,
    languages: ["de"],
    tags: ["classical", "piano", "baroque"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-de-berlin",
    name: "ByteFM Hamburg",
    url: "https://ice1.somafm.com/indiepop-128-mp3",
    countryCode: "DE",
    city: "Berlin",
    lat: 52.52,
    lon: 13.41,
    languages: ["de"],
    tags: ["indie", "electronic", "alternative"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-no-oslo",
    name: "NRK Jazz Oslo",
    url: "https://lyd.nrk.no/nrk_radio_jazz_mp3_h",
    countryCode: "NO",
    city: "Oslo",
    lat: 59.91,
    lon: 10.75,
    languages: ["no"],
    tags: ["jazz", "nordic", "night", "acoustic"],
    bitrate: 192,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-fi-helsinki",
    name: "Yle Klassinen Helsinki",
    url: "https://ice1.somafm.com/deepspaceone-128-mp3",
    countryCode: "FI",
    city: "Helsinki",
    lat: 60.17,
    lon: 24.94,
    languages: ["fi"],
    tags: ["classical", "ambient", "nordic"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-se-stockholm",
    name: "SR P2 Musik Stockholm",
    url: "https://http-live.sr.se/p2musik-mp3-192",
    countryCode: "SE",
    city: "Stockholm",
    lat: 59.33,
    lon: 18.07,
    languages: ["sv"],
    tags: ["classical", "jazz", "folk"],
    bitrate: 192,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-it-milan",
    name: "Radio Monte Carlo Milano",
    url: "https://ice1.somafm.com/secretagent-128-mp3",
    countryCode: "IT",
    city: "Milan",
    lat: 45.46,
    lon: 9.19,
    languages: ["it"],
    tags: ["lounge", "jazz", "chill"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-es-madrid",
    name: "Radio 3 Madrid",
    url: "https://ice1.somafm.com/sonicuniverse-128-mp3",
    countryCode: "ES",
    city: "Madrid",
    lat: 40.42,
    lon: -3.7,
    languages: ["es"],
    tags: ["indie", "jazz", "world"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-br-rio",
    name: "Bossa Jazz Brasil",
    url: "https://ice1.somafm.com/bossa-128-mp3",
    countryCode: "BR",
    city: "Rio de Janeiro",
    lat: -22.91,
    lon: -43.17,
    languages: ["pt"],
    tags: ["bossa", "jazz", "samba", "chill"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-ar-buenos-aires",
    name: "Nacional Clasica Buenos Aires",
    url: "https://ice1.somafm.com/folkfwd-128-mp3",
    countryCode: "AR",
    city: "Buenos Aires",
    lat: -34.6,
    lon: -58.38,
    languages: ["es"],
    tags: ["classical", "tango", "acoustic"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-kr-seoul",
    name: "KBS Classic FM Seoul",
    url: "https://ice1.somafm.com/vaporwaves-128-mp3",
    countryCode: "KR",
    city: "Seoul",
    lat: 37.57,
    lon: 126.98,
    languages: ["ko"],
    tags: ["classical", "lofi", "piano", "night"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-tr-istanbul",
    name: "Acik Radyo Istanbul",
    url: "https://ice1.somafm.com/suburbsofgoa-128-mp3",
    countryCode: "TR",
    city: "Istanbul",
    lat: 41.01,
    lon: 28.98,
    languages: ["tr"],
    tags: ["world", "jazz", "indie"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-gr-athens",
    name: "Kosmos 93.6 Athens",
    url: "https://ice1.somafm.com/seveninchsoul-128-mp3",
    countryCode: "GR",
    city: "Athens",
    lat: 37.98,
    lon: 23.73,
    languages: ["el"],
    tags: ["world", "soul", "mediterranean"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-ma-casablanca",
    name: "Hit Radio Maghreb",
    url: "https://ice1.somafm.com/beatblender-128-mp3",
    countryCode: "MA",
    city: "Casablanca",
    lat: 33.57,
    lon: -7.59,
    languages: ["ar", "fr"],
    tags: ["world", "chill", "electronic"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-ke-nairobi",
    name: "Capital FM Nairobi",
    url: "https://ice1.somafm.com/fluid-128-mp3",
    countryCode: "KE",
    city: "Nairobi",
    lat: -1.29,
    lon: 36.82,
    languages: ["sw", "en"],
    tags: ["soul", "jazz", "world"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-mx-cdmx",
    name: "Horizonte 107.9 Mexico City",
    url: "https://ice1.somafm.com/illstreet-128-mp3",
    countryCode: "MX",
    city: "Mexico City",
    lat: 19.43,
    lon: -99.13,
    languages: ["es"],
    tags: ["jazz", "blues", "night"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-pl-warsaw",
    name: "Radio Nowy Swiat",
    url: "https://ice1.somafm.com/defcon-128-mp3",
    countryCode: "PL",
    city: "Warsaw",
    lat: 52.23,
    lon: 21.01,
    languages: ["pl"],
    tags: ["indie", "jazz", "rock"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-gb-london",
    name: "NTS Radio 1 London",
    url: "https://stream-relay-geo.ntslive.net/stream",
    countryCode: "GB",
    city: "London",
    lat: 51.51,
    lon: -0.13,
    languages: ["en"],
    tags: ["electronic", "ambient", "eclectic"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-us-sf",
    name: "SomaFM Groove Salad",
    url: "https://ice1.somafm.com/groovesalad-256-mp3",
    countryCode: "US",
    city: "San Francisco",
    lat: 37.77,
    lon: -122.42,
    languages: ["en"],
    tags: ["ambient", "chill", "electronic", "lofi"],
    bitrate: 256,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-au-sydney",
    name: "ABC Jazz Sydney",
    url: "https://ice1.somafm.com/sf1033-128-mp3",
    countryCode: "AU",
    city: "Sydney",
    lat: -33.87,
    lon: 151.21,
    languages: ["en"],
    tags: ["jazz", "ambient", "chill"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
  {
    id: "seed-nz-auckland",
    name: "RNZ Concert Auckland",
    url: "https://ice1.somafm.com/spacestation-128-mp3",
    countryCode: "NZ",
    city: "Auckland",
    lat: -36.85,
    lon: 174.76,
    languages: ["en"],
    tags: ["classical", "ambient", "piano"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  },
];

export interface LoadedWorldRadioCatalog {
  readonly stations: readonly WorldRadioStation[];
  readonly attribution: string;
  readonly countryCount: number;
  readonly isFallback: boolean;
  readonly generatedAt: string;
}

const LONG_CATALOG_PLACE_SHORT_NAMES: Readonly<Record<string, string>> = {
  "the united kingdom of great britain and no": "United Kingdom",
  "the united kingdom of great britain and northern ireland": "United Kingdom",
  "ascension and tristan da cunha saint helen": "Saint Helena",
  "saint helena, ascension and tristan da cunha": "Saint Helena",
  "the democratic peoples republic of korea": "North Korea",
  "the democratic republic of the congo": "DR Congo",
  "the united states minor outlying islands": "US Outlying Islands",
  "the russian federation": "Russia",
  "the united states of america": "United States",
};

/**
 * Normalizes overlong or 42-character-truncated radio-browser.info country/state
 * names into clean display names without mid-word cutoffs (e.g. "... And No").
 */
export function normalizeWorldRadioPlaceName(
  rawCity: string | null | undefined,
  countryCode: string,
): string {
  const trimmed = typeof rawCity === "string" ? rawCity.trim() : "";
  if (!trimmed) return countryCode;
  const canonical = LONG_CATALOG_PLACE_SHORT_NAMES[trimmed.toLowerCase()];
  return canonical ?? trimmed;
}

export function decodeColumnarCatalog(
  raw: unknown,
): LoadedWorldRadioCatalog | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Partial<WorldRadioColumnarCatalog>;
  if (data.version !== 1 || !data.tables || !data.columns) return null;
  const { tables, columns } = data;
  if (
    !Array.isArray(tables.countries) ||
    !Array.isArray(tables.cities) ||
    !Array.isArray(tables.languages) ||
    !Array.isArray(tables.tags) ||
    !Array.isArray(tables.codecs) ||
    !Array.isArray(columns.id) ||
    !Array.isArray(columns.name) ||
    !Array.isArray(columns.url)
  ) {
    return null;
  }

  const count = columns.id.length;
  const stations: WorldRadioStation[] = [];
  const countriesSeen = new Set<string>();

  for (let i = 0; i < count; i += 1) {
    const id = columns.id[i];
    const name = columns.name[i];
    const url = columns.url[i];
    if (!id || !name || !url) continue;
    const countryCode = tables.countries[columns.cc[i] ?? -1] ?? "XX";
    const city = normalizeWorldRadioPlaceName(
      tables.cities[columns.city[i] ?? -1],
      countryCode,
    );
    const lat = columns.lat[i] ?? 0;
    const lon = columns.lon[i] ?? 0;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const langIndices = columns.langs[i] ?? [];
    const tagIndices = columns.tags[i] ?? [];
    const languages = langIndices
      .map((idx) => tables.languages[idx])
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    const tags = tagIndices
      .map((idx) => tables.tags[idx])
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    const bitrate = columns.bitrate[i] ?? 128;
    const codec = tables.codecs[columns.codec[i] ?? -1] ?? "MP3";
    const httpsReady =
      (columns.httpsReady[i] ?? 0) === 1 || url.startsWith("https://");

    countriesSeen.add(countryCode);
    stations.push({
      id,
      name,
      url,
      countryCode,
      city,
      lat,
      lon,
      languages,
      tags,
      bitrate,
      codec,
      httpsReady,
    });
  }

  if (stations.length === 0) return null;
  return {
    stations,
    attribution:
      typeof data.attribution === "string" && data.attribution.trim()
        ? data.attribution.trim()
        : WORLD_RADIO_ATTRIBUTION,
    countryCount: countriesSeen.size,
    isFallback: false,
    generatedAt: typeof data.generatedAt === "string" ? data.generatedAt : "",
  };
}

let cachedCatalog: LoadedWorldRadioCatalog | null = null;
let inflightCatalog: Promise<LoadedWorldRadioCatalog> | null = null;

export function getFallbackCatalog(): LoadedWorldRadioCatalog {
  const countries = new Set(FALLBACK_SEED_STATIONS.map((s) => s.countryCode));
  return {
    stations: FALLBACK_SEED_STATIONS,
    attribution: WORLD_RADIO_ATTRIBUTION,
    countryCount: countries.size,
    isFallback: true,
    generatedAt: "",
  };
}

export async function loadWorldRadioCatalog(
  signal?: AbortSignal,
): Promise<LoadedWorldRadioCatalog> {
  if (!isPublicRadioDirectoryEnabled()) {
    return {
      stations: [],
      attribution: "",
      countryCount: 0,
      isFallback: false,
      generatedAt: "",
    };
  }
  if (cachedCatalog) return cachedCatalog;
  if (!inflightCatalog) {
    inflightCatalog = fetchWorldRadioCatalogJson(signal)
      .then((raw) => {
        const decoded = decodeColumnarCatalog(raw);
        if (decoded) {
          cachedCatalog = decoded;
          return decoded;
        }
        return getFallbackCatalog();
      })
      .catch(() => getFallbackCatalog())
      .finally(() => {
        inflightCatalog = null;
      });
  }
  return await inflightCatalog;
}

export function resetWorldRadioCatalogCacheForTest(): void {
  cachedCatalog = null;
  inflightCatalog = null;
}

function stableHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function makeCustomStation(
  name: string,
  url: string,
  meta?: { countryCode?: string; city?: string; tags?: string[] },
): WorldRadioStation | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const normalizedUrl = parsed.toString();
  const cleanName = name.trim().slice(0, 80) || parsed.hostname;
  const cc =
    meta?.countryCode && /^[A-Z]{2}$/iu.test(meta.countryCode)
      ? meta.countryCode.toUpperCase()
      : "XX";
  return {
    id: `custom-${stableHash(normalizedUrl)}`,
    name: cleanName,
    url: normalizedUrl,
    countryCode: cc,
    city: meta?.city?.trim().slice(0, 64) || "Custom",
    lat: 0,
    lon: 0,
    languages: [],
    tags: meta?.tags?.slice(0, 4) ?? ["custom"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: parsed.protocol === "https:",
    custom: true,
  };
}

/**
 * Parses user-supplied M3U/M3U8 or OPML station playlists cleanly on-device
 * (supporting both App Store 5.2.3 BYO mode and personal custom streams).
 */
export function parseCustomStationPlaylist(
  rawText: string,
): WorldRadioStation[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const results: WorldRadioStation[] = [];
  const seenUrls = new Set<string>();

  const pushUnique = (station: WorldRadioStation | null) => {
    if (!station) return;
    const key = station.url.toLowerCase();
    if (seenUrls.has(key)) return;
    seenUrls.add(key);
    results.push(station);
  };

  if (/<opml\b/iu.test(trimmed) || /<outline\b/iu.test(trimmed)) {
    const outlineRe = /<outline\b([^>]+)\/?>/giu;
    const attrRe = /([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
    for (const match of trimmed.matchAll(outlineRe)) {
      const attrs: Record<string, string> = {};
      for (const attr of (match[1] ?? "").matchAll(attrRe)) {
        const key = (attr[1] ?? "").toLowerCase();
        attrs[key] = decodeXmlEntities(attr[2] ?? attr[3] ?? "");
      }
      const streamUrl = attrs.url || attrs.xmlurl || attrs.htmlurl || "";
      if (!streamUrl) continue;
      const title = attrs.text || attrs.title || "";
      const tags = attrs.category
        ? attrs.category
            .split(",")
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean)
        : ["custom"];
      pushUnique(
        makeCustomStation(title, streamUrl, {
          countryCode: attrs.country,
          city: attrs.city,
          tags,
        }),
      );
      if (results.length >= 200) break;
    }
    return results;
  }

  // M3U / M3U8 / plain newline URL list
  let pendingTitle = "";
  let pendingGroup = "";
  for (const rawLine of trimmed.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const commaIdx = line.indexOf(",");
      pendingTitle = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : "";
      const groupMatch = /group-title="([^"]+)"/iu.exec(line);
      pendingGroup = groupMatch?.[1]?.trim().toLowerCase() ?? "";
      continue;
    }
    if (line.startsWith("#")) continue;
    pushUnique(
      makeCustomStation(pendingTitle, line, {
        tags: pendingGroup ? [pendingGroup] : ["custom"],
      }),
    );
    pendingTitle = "";
    pendingGroup = "";
    if (results.length >= 200) break;
  }

  return results;
}
