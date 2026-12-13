#!/usr/bin/env node

/**
 * Curated offline World Radio catalog builder for LingerX.
 *
 * Queries public radio-browser.info mirrors, filters for high-uptime geo-tagged
 * streams, deduplicates resolved stream URLs, caps Zeno.fm mass clones, ensures
 * broad 150+ country coverage, and emits compact columnar JSON + gzip snapshots
 * under apps/web/public/world-radio/.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const OUTPUT_DIR = resolve(REPO_ROOT, "apps/web/public/world-radio");
const OUTPUT_JSON_PATH = resolve(OUTPUT_DIR, "catalog.v1.json");
const OUTPUT_GZ_PATH = resolve(OUTPUT_DIR, "catalog.v1.json.gz");

const USER_AGENT = "LingerX-CatalogBuilder/1.0";
const ATTRIBUTION = "Station directory via radio-browser.info (Public Domain)";
const MIRROR_HOSTS = [
  "https://de1.api.radio-browser.info",
  "https://nl1.api.radio-browser.info",
  "https://at1.api.radio-browser.info",
  "https://de2.api.radio-browser.info",
  "https://fi1.api.radio-browser.info",
];

const TARGET_MAX_STATIONS = 5_500;
const MIN_BITRATE = 64;
const MAX_ZENO_PER_COUNTRY = 2;
const MAX_STATIONS_PER_COUNTRY = 140;
const PREFERRED_CODECS = new Set(["MP3", "AAC", "AAC+", "OGG", "OPUS"]);

const LANGUAGE_NAME_TO_ISO = {
  afrikaans: "af",
  albanian: "sq",
  amharic: "am",
  arabic: "ar",
  armenian: "hy",
  azerbaijani: "az",
  basque: "eu",
  belarusian: "be",
  bengali: "bn",
  bosnian: "bs",
  bulgarian: "bg",
  burmese: "my",
  cantonese: "zh",
  catalan: "ca",
  chinese: "zh",
  croatian: "hr",
  czech: "cs",
  danish: "da",
  dutch: "nl",
  english: "en",
  estonian: "et",
  farsi: "fa",
  filipino: "tl",
  finnish: "fi",
  flemish: "nl",
  french: "fr",
  galician: "gl",
  georgian: "ka",
  german: "de",
  greek: "el",
  gujarati: "gu",
  hebrew: "he",
  hindi: "hi",
  hungarian: "hu",
  icelandic: "is",
  indonesian: "id",
  irish: "ga",
  italian: "it",
  japanese: "ja",
  javanese: "jv",
  kannada: "kn",
  kazakh: "kk",
  khmer: "km",
  korean: "ko",
  kurdish: "ku",
  kyrgyz: "ky",
  lao: "lo",
  latvian: "lv",
  lithuanian: "lt",
  luxembourgish: "lb",
  macedonian: "mk",
  malay: "ms",
  malayalam: "ml",
  maltese: "mt",
  mandarin: "zh",
  marathi: "mr",
  mongolian: "mn",
  nepali: "ne",
  norwegian: "no",
  pashto: "ps",
  persian: "fa",
  polish: "pl",
  portuguese: "pt",
  punjabi: "pa",
  romanian: "ro",
  russian: "ru",
  scottish: "gd",
  serbian: "sr",
  sinhala: "si",
  slovak: "sk",
  slovenian: "sl",
  somali: "so",
  spanish: "es",
  swahili: "sw",
  swedish: "sv",
  tagalog: "tl",
  tamil: "ta",
  telugu: "te",
  thai: "th",
  turkish: "tr",
  ukrainian: "uk",
  urdu: "ur",
  uzbek: "uz",
  vietnamese: "vi",
  welsh: "cy",
  yoruba: "yo",
  zulu: "zu",
};

function normalizeCodec(raw) {
  if (typeof raw !== "string") return "";
  const upper = raw.trim().toUpperCase();
  if (upper === "MP3" || upper === "MPEG") return "MP3";
  if (upper === "AAC+" || upper === "AACP" || upper === "HE-AAC") return "AAC+";
  if (upper.startsWith("AAC")) return "AAC";
  if (upper === "OGG" || upper === "VORBIS") return "OGG";
  if (upper === "OPUS") return "OPUS";
  return upper;
}

function normalizeUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (!parsed.hostname || parsed.hostname === "localhost") return "";
    if (
      parsed.hostname.startsWith("127.") ||
      parsed.hostname.startsWith("10.")
    ) {
      return "";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

function dedupeUrlKey(url) {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.replace(/\/+$/u, "") || "/";
    return `${parsed.hostname.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return url.toLowerCase();
  }
}

function isZenoUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "zeno.fm" || host.endsWith(".zeno.fm");
  } catch {
    return false;
  }
}

function cleanText(raw, maxLen) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s{2,}/gu, " ")
    .trim()
    .slice(0, maxLen);
}

function parseLanguages(rawCodes, rawNames) {
  const out = new Set();
  if (typeof rawCodes === "string" && rawCodes.trim()) {
    for (const token of rawCodes.split(/[,;/|]+/u)) {
      const code = token.trim().toLowerCase().split("-")[0] ?? "";
      if (/^[a-z]{2,3}$/u.test(code)) {
        out.add(
          code === "cmn" || code === "yue" || code === "zho"
            ? "zh"
            : code.slice(0, 2),
        );
      }
    }
  }
  if (out.size === 0 && typeof rawNames === "string" && rawNames.trim()) {
    for (const token of rawNames.split(/[,;/|]+/u)) {
      const key = token.trim().toLowerCase();
      if (key && Object.hasOwn(LANGUAGE_NAME_TO_ISO, key)) {
        out.add(LANGUAGE_NAME_TO_ISO[key]);
      } else if (/^[a-z]{2}$/u.test(key)) {
        out.add(key);
      }
    }
  }
  return [...out].slice(0, 3);
}

function parseTags(rawTags) {
  if (typeof rawTags !== "string" || !rawTags.trim()) return [];
  const out = [];
  const seen = new Set();
  for (const token of rawTags.split(",")) {
    const cleaned = token
      .trim()
      .toLowerCase()
      .replace(/\s+/gu, " ")
      .slice(0, 24);
    if (!cleaned || cleaned.length < 2 || seen.has(cleaned)) continue;
    if (/^https?:/u.test(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 4) break;
  }
  return out;
}

function roundCoord(value) {
  return Math.round(value * 100) / 100;
}

async function fetchJsonWithMirrors(pathAndQuery) {
  let lastError;
  for (const host of MIRROR_HOSTS) {
    const url = `${host}${pathAndQuery}`;
    try {
      const response = await fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) {
        lastError = new Error(`${host} returned HTTP ${response.status}`);
        continue;
      }
      return await response.json();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("All radio-browser.info mirrors failed");
}

async function fetchRawStations() {
  const queries = [
    "/json/stations/search?has_geo_info=true&hidebroken=true&order=clickcount&reverse=true&limit=2500&offset=0",
    "/json/stations/search?has_geo_info=true&hidebroken=true&order=clickcount&reverse=true&limit=2500&offset=2500",
    "/json/stations/search?has_geo_info=true&hidebroken=true&order=clickcount&reverse=true&limit=2500&offset=5000",
    "/json/stations/search?has_geo_info=true&hidebroken=true&order=clickcount&reverse=true&limit=2500&offset=7500",
    "/json/stations/search?has_geo_info=true&hidebroken=true&order=votes&reverse=true&limit=2500&offset=0",
    "/json/stations/search?has_geo_info=true&hidebroken=true&order=votes&reverse=true&limit=2500&offset=2500",
    "/json/stations/search?has_geo_info=true&hidebroken=true&order=countrycode&reverse=false&limit=2500&offset=0",
    "/json/stations/search?has_geo_info=true&hidebroken=true&order=countrycode&reverse=true&limit=2500&offset=0",
    "/json/stations/search?has_geo_info=true&hidebroken=true&order=bitrate&reverse=true&limit=2500&offset=0",
  ];
  const combined = [];
  for (const query of queries) {
    process.stdout.write(`Fetching ${query} ...\n`);
    const rows = await fetchJsonWithMirrors(query);
    if (Array.isArray(rows)) {
      combined.push(...rows);
      process.stdout.write(`  received ${rows.length} rows\n`);
    }
  }
  return combined;
}

function normalizeCandidate(row) {
  if (!row || typeof row !== "object") return null;
  if (Number(row.lastcheckok) !== 1) return null;

  const bitrate = Number(row.bitrate);
  if (!Number.isFinite(bitrate) || bitrate < MIN_BITRATE) return null;

  const lat = Number(row.geo_lat);
  const lon = Number(row.geo_long);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -85 ||
    lat > 85 ||
    lon < -180 ||
    lon > 180 ||
    (Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001)
  ) {
    return null;
  }

  const url = normalizeUrl(row.url_resolved || row.url);
  if (!url) return null;

  const cc =
    typeof row.countrycode === "string"
      ? row.countrycode.trim().toUpperCase()
      : "";
  if (!/^[A-Z]{2}$/u.test(cc)) return null;

  const name = cleanText(row.name, 64);
  if (!name) return null;

  const codec = normalizeCodec(row.codec);
  if (!PREFERRED_CODECS.has(codec)) return null;

  const httpsReady = url.startsWith("https://");
  const votes = Math.max(0, Number(row.votes) || 0);
  const clicks = Math.max(0, Number(row.clickcount) || 0);
  const isHls = Number(row.hls) === 1;
  if (isHls) return null;

  const city = cleanText(row.state, 42) || cleanText(row.country, 42) || cc;
  const rawUuid =
    typeof row.stationuuid === "string" ? row.stationuuid.trim() : "";
  const id = rawUuid
    ? rawUuid.replace(/-/gu, "").slice(0, 14)
    : dedupeUrlKey(url).slice(0, 14);
  const langs = parseLanguages(row.languagecodes, row.language);
  const tags = parseTags(row.tags);

  const codecBoost =
    codec === "MP3" || codec === "AAC" || codec === "AAC+" ? 1.15 : 1.0;
  const httpsBoost = httpsReady ? 1.5 : 0.75;
  const bitrateBoost = Math.min(1.4, bitrate / 128);
  const rankScore = Math.round(
    (Math.log1p(clicks) * 14 + Math.log1p(votes) * 18 + 10) *
      codecBoost *
      httpsBoost *
      bitrateBoost,
  );

  return {
    id,
    name,
    url,
    urlKey: dedupeUrlKey(url),
    cc,
    city,
    lat: roundCoord(lat),
    lon: roundCoord(lon),
    langs,
    tags,
    bitrate: Math.min(512, Math.round(bitrate)),
    codec,
    httpsReady,
    isZeno: isZenoUrl(url),
    score: rankScore,
  };
}

function curateStations(rawRows) {
  const bestByUrl = new Map();
  for (const row of rawRows) {
    const candidate = normalizeCandidate(row);
    if (!candidate) continue;
    const prev = bestByUrl.get(candidate.urlKey);
    if (!prev || candidate.score > prev.score) {
      bestByUrl.set(candidate.urlKey, candidate);
    }
  }

  // Group by country and enforce Zeno.fm clone cap (max 2 per country).
  const byCountry = new Map();
  for (const station of bestByUrl.values()) {
    const list = byCountry.get(station.cc) ?? [];
    list.push(station);
    byCountry.set(station.cc, list);
  }

  const countryQueues = new Map();
  for (const [cc, list] of byCountry.entries()) {
    list.sort((a, b) => {
      if (a.httpsReady !== b.httpsReady) return a.httpsReady ? -1 : 1;
      if (b.score !== a.score) return b.score - a.score;
      return b.bitrate - a.bitrate;
    });

    const filtered = [];
    let zenoCount = 0;
    const seenNames = new Set();
    for (const station of list) {
      if (station.isZeno) {
        if (zenoCount >= MAX_ZENO_PER_COUNTRY) continue;
        zenoCount += 1;
      }
      const nameKey = station.name.toLowerCase();
      if (seenNames.has(nameKey)) continue;
      seenNames.add(nameKey);
      filtered.push(station);
      if (filtered.length >= MAX_STATIONS_PER_COUNTRY) break;
    }
    if (filtered.length > 0) {
      countryQueues.set(cc, filtered);
    }
  }

  // Round-robin across countries so every reachable country enters the snapshot,
  // then fill remaining slots proportionally by score.
  const selected = [];
  const countryCodes = [...countryQueues.keys()].sort();
  const cursors = new Map(countryCodes.map((cc) => [cc, 0]));

  // Pass 1: up to 12 stations per country round-robin to guarantee global diversity.
  for (
    let round = 0;
    round < 12 && selected.length < TARGET_MAX_STATIONS;
    round += 1
  ) {
    for (const cc of countryCodes) {
      const queue = countryQueues.get(cc);
      const cursor = cursors.get(cc) ?? 0;
      if (queue && cursor < queue.length) {
        selected.push(queue[cursor]);
        cursors.set(cc, cursor + 1);
        if (selected.length >= TARGET_MAX_STATIONS) break;
      }
    }
  }

  // Pass 2: fill remaining capacity with highest-ranked stations globally.
  if (selected.length < TARGET_MAX_STATIONS) {
    const leftovers = [];
    for (const cc of countryCodes) {
      const queue = countryQueues.get(cc);
      const cursor = cursors.get(cc) ?? 0;
      if (queue && cursor < queue.length) {
        leftovers.push(...queue.slice(cursor));
      }
    }
    leftovers.sort((a, b) => {
      if (a.httpsReady !== b.httpsReady) return a.httpsReady ? -1 : 1;
      return b.score - a.score;
    });
    for (const station of leftovers) {
      if (selected.length >= TARGET_MAX_STATIONS) break;
      selected.push(station);
    }
  }

  // Stable sort by country code then descending score for better gzip compression.
  selected.sort((a, b) => a.cc.localeCompare(b.cc) || b.score - a.score);
  return selected;
}

function buildColumnarPayload(stations) {
  const countryTable = [];
  const countryIdx = new Map();
  const cityTable = [];
  const cityIdx = new Map();
  const langTable = [];
  const langIdx = new Map();
  const tagTable = [];
  const tagIdx = new Map();
  const codecTable = [];
  const codecIdx = new Map();

  const intern = (table, map, value) => {
    let idx = map.get(value);
    if (idx === undefined) {
      idx = table.length;
      table.push(value);
      map.set(value, idx);
    }
    return idx;
  };

  const id = [];
  const name = [];
  const url = [];
  const cc = [];
  const city = [];
  const lat = [];
  const lon = [];
  const langs = [];
  const tags = [];
  const bitrate = [];
  const codec = [];
  const httpsReady = [];

  for (const s of stations) {
    id.push(s.id);
    name.push(s.name);
    url.push(s.url);
    cc.push(intern(countryTable, countryIdx, s.cc));
    city.push(intern(cityTable, cityIdx, s.city));
    lat.push(s.lat);
    lon.push(s.lon);
    langs.push(s.langs.map((l) => intern(langTable, langIdx, l)));
    tags.push(s.tags.map((tg) => intern(tagTable, tagIdx, tg)));
    bitrate.push(s.bitrate);
    codec.push(intern(codecTable, codecIdx, s.codec));
    httpsReady.push(s.httpsReady ? 1 : 0);
  }

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    attribution: ATTRIBUTION,
    stationCount: stations.length,
    countryCount: countryTable.length,
    tables: {
      countries: countryTable,
      cities: cityTable,
      languages: langTable,
      tags: tagTable,
      codecs: codecTable,
    },
    columns: {
      id,
      name,
      url,
      cc,
      city,
      lat,
      lon,
      langs,
      tags,
      bitrate,
      codec,
      httpsReady,
    },
  };
}

async function main() {
  const writePlainJson = process.argv.includes("--write-json");
  const rawRows = await fetchRawStations();
  const curated = curateStations(rawRows);
  const payload = buildColumnarPayload(curated);
  const jsonText = JSON.stringify(payload);
  const jsonBytes = Buffer.from(jsonText, "utf8");
  const gzBytes = await gzipAsync(jsonBytes, { level: 9 });

  await mkdir(OUTPUT_DIR, { recursive: true });
  await writeFile(OUTPUT_GZ_PATH, gzBytes);
  if (writePlainJson) {
    await writeFile(OUTPUT_JSON_PATH, jsonBytes);
  }

  const httpsCount = curated.filter((s) => s.httpsReady).length;
  process.stdout.write(
    [
      "World Radio catalog snapshot built:",
      `  stations: ${payload.stationCount} (${httpsCount} HTTPS-ready)`,
      `  countries: ${payload.countryCount}`,
      `  uncompressed json: ${(jsonBytes.length / 1024).toFixed(1)} KiB${writePlainJson ? ` -> ${OUTPUT_JSON_PATH}` : " (in-memory)"}`,
      `  gzip: ${(gzBytes.length / 1024).toFixed(1)} KiB -> ${OUTPUT_GZ_PATH}`,
      "",
    ].join("\n"),
  );
}

main().catch((error) => {
  process.stderr.write(
    `Failed to build World Radio catalog: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
