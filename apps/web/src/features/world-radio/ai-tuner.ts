import {
  requestWorldRadioAiTune,
  type WorldRadioBridgeConfig,
} from "@/features/teamhub/world-radio-client";

import { estimateLocalTime, computeSolarPhase } from "./geo-math";
import type {
  WorldRadioAiTuneChip,
  WorldRadioAiTuneFilter,
  WorldRadioSolarPhase,
  WorldRadioStation,
} from "./types";

interface KeywordGroup<T> {
  readonly value: T;
  readonly keywords: readonly string[];
}

// Repository code is strictly English-only; CJK matching tokens use \uXXXX escapes.
const REGION_GROUPS: readonly KeywordGroup<readonly string[]>[] = [
  {
    value: ["JP"],
    keywords: [
      "japan",
      "tokyo",
      "kyoto",
      "osaka",
      "\u65e5\u672c",
      "\u4e1c\u4eac",
      "\u4eac\u90fd",
    ],
  },
  {
    value: ["IS"],
    keywords: [
      "iceland",
      "reykjavik",
      "\u51b0\u5c9b",
      "\u96f7\u514b\u96c5\u672a\u514b",
    ],
  },
  {
    value: ["PT"],
    keywords: [
      "portugal",
      "lisbon",
      "porto",
      "\u8461\u8404\u7259",
      "\u91cc\u65af\u672c",
    ],
  },
  {
    value: ["FR"],
    keywords: ["france", "paris", "lyon", "\u6cd5\u56fd", "\u5df4\u9ece"],
  },
  {
    value: ["DE"],
    keywords: ["germany", "berlin", "munich", "\u5fb7\u56fd", "\u67cf\u6797"],
  },
  {
    value: ["GB"],
    keywords: ["uk", "britain", "london", "\u82f1\u56fd", "\u4f26\u6566"],
  },
  {
    value: ["IT"],
    keywords: [
      "italy",
      "milan",
      "rome",
      "\u610f\u5927\u5229",
      "\u7c73\u5170",
      "\u7f57\u9a6c",
    ],
  },
  {
    value: ["ES"],
    keywords: [
      "spain",
      "madrid",
      "barcelona",
      "\u897f\u73ed\u7259",
      "\u9a6c\u5fb7\u91cc",
    ],
  },
  {
    value: ["CH"],
    keywords: [
      "switzerland",
      "swiss",
      "zurich",
      "\u745e\u58eb",
      "\u82cf\u9ece\u4e16",
    ],
  },
  {
    value: ["NO", "SE", "FI", "DK", "IS"],
    keywords: ["nordic", "scandinavia", "\u5317\u6b27"],
  },
  {
    value: ["NO"],
    keywords: ["norway", "oslo", "\u632a\u5a01", "\u5965\u65af\u9646"],
  },
  {
    value: ["SE"],
    keywords: [
      "sweden",
      "stockholm",
      "\u745e\u5178",
      "\u65af\u5fb7\u54e5\u5c14\u6469",
    ],
  },
  {
    value: ["FI"],
    keywords: [
      "finland",
      "helsinki",
      "\u82ac\u5170",
      "\u8d6b\u5c14\u8f9b\u57fa",
    ],
  },
  {
    value: ["KR"],
    keywords: ["korea", "seoul", "\u97e9\u56fd", "\u9996\u5c14"],
  },
  {
    value: ["BR"],
    keywords: ["brazil", "rio", "sao paulo", "\u5df4\u897f", "\u91cc\u7ea6"],
  },
  {
    value: ["AR"],
    keywords: ["argentina", "buenos aires", "\u963f\u6839\u5ef7"],
  },
  { value: ["MX"], keywords: ["mexico", "\u58a8\u897f\u54e5"] },
  {
    value: ["TR"],
    keywords: [
      "turkey",
      "istanbul",
      "\u571f\u8033\u5176",
      "\u4f0a\u65af\u5766\u5e03\u5c14",
    ],
  },
  {
    value: ["GR"],
    keywords: ["greece", "athens", "\u5e0c\u814a", "\u96c5\u5178"],
  },
  {
    value: ["AU", "NZ"],
    keywords: [
      "australia",
      "sydney",
      "melbourne",
      "new zealand",
      "\u6fb3\u5927\u5229\u4e9a",
      "\u65b0\u897f\u5170",
    ],
  },
  {
    value: [
      "FR",
      "DE",
      "IT",
      "ES",
      "PT",
      "NL",
      "CH",
      "AT",
      "SE",
      "NO",
      "FI",
      "GB",
      "PL",
      "CZ",
      "GR",
    ],
    keywords: ["europe", "\u6b27\u6d32"],
  },
  {
    value: ["BR", "AR", "MX", "CO", "CL", "PE"],
    keywords: ["latin", "south america", "\u62c9\u7f8e", "\u5357\u7f8e"],
  },
  {
    value: ["ZA", "KE", "MA", "EG", "NG", "GH"],
    keywords: ["africa", "\u975e\u6d32"],
  },
];

const TAG_GROUPS: readonly KeywordGroup<string>[] = [
  { value: "jazz", keywords: ["jazz", "bebop", "swing", "\u7235\u58eb"] },
  {
    value: "ambient",
    keywords: [
      "ambient",
      "drone",
      "atmospheric",
      "\u6c1b\u56f4",
      "\u73af\u5883\u97f3",
    ],
  },
  {
    value: "classical",
    keywords: ["classical", "symphony", "baroque", "orchestra", "\u53e4\u5178"],
  },
  { value: "piano", keywords: ["piano", "\u94a2\u7434"] },
  { value: "lofi", keywords: ["lofi", "lo-fi", "beats", "study"] },
  {
    value: "chill",
    keywords: [
      "chill",
      "lounge",
      "calm",
      "relax",
      "downtempo",
      "\u653e\u677e",
      "\u8212\u7f13",
      "\u5b89\u9759",
    ],
  },
  {
    value: "electronic",
    keywords: ["electronic", "synth", "techno", "house", "\u7535\u5b50"],
  },
  { value: "indie", keywords: ["indie", "alternative", "\u72ec\u7acb"] },
  {
    value: "folk",
    keywords: ["folk", "acoustic", "fado", "\u6c11\u8c23", "\u539f\u58f0"],
  },
  { value: "bossa", keywords: ["bossa", "samba", "\u6ce2\u8428"] },
  { value: "soul", keywords: ["soul", "funk", "rnb", "\u7075\u9b42\u4e50"] },
  { value: "blues", keywords: ["blues", "\u84dd\u8c03", "\u5e03\u9c81\u65af"] },
  { value: "rock", keywords: ["rock", "\u6447\u6eda"] },
  {
    value: "world",
    keywords: ["world", "eclectic", "\u4e16\u754c\u97f3\u4e50"],
  },
  { value: "news", keywords: ["news", "talk", "\u65b0\u95fb", "\u8bbf\u8c08"] },
];

const LANGUAGE_LEARN_GROUPS: readonly KeywordGroup<string>[] = [
  { value: "ja", keywords: ["japanese", "\u65e5\u8bed", "\u65e5\u6587"] },
  { value: "fr", keywords: ["french", "\u6cd5\u8bed", "\u6cd5\u6587"] },
  {
    value: "es",
    keywords: ["spanish", "\u897f\u8bed", "\u897f\u73ed\u7259\u8bed"],
  },
  { value: "de", keywords: ["german", "\u5fb7\u8bed", "\u5fb7\u6587"] },
  { value: "it", keywords: ["italian", "\u610f\u5927\u5229\u8bed"] },
  {
    value: "pt",
    keywords: ["portuguese", "\u8461\u8bed", "\u8461\u8404\u7259\u8bed"],
  },
  { value: "ko", keywords: ["korean", "\u97e9\u8bed"] },
  { value: "ru", keywords: ["russian", "\u4fc4\u8bed"] },
  { value: "ar", keywords: ["arabic", "\u963f\u62c9\u4f2f\u8bed"] },
];

function containsAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((token) => haystack.includes(token));
}

/**
 * Deterministic client-side natural-language radio filter mirror.
 * Works 100% offline with zero LLM latency when local-daemon bridge is absent.
 */
export function parseAiTunePrompt(
  prompt: string,
  _nowUtcIso: string,
  userLanguages: readonly string[],
): WorldRadioAiTuneFilter {
  const text = prompt.trim().toLowerCase();
  if (!text) return {};

  const countries = new Set<string>();
  for (const group of REGION_GROUPS) {
    if (containsAny(text, group.keywords)) {
      for (const cc of group.value) countries.add(cc);
    }
  }

  const tags = new Set<string>();
  for (const group of TAG_GROUPS) {
    if (containsAny(text, group.keywords)) {
      tags.add(group.value);
    }
  }

  let localHourMin: number | undefined;
  let localHourMax: number | undefined;
  let solarPhase: WorldRadioSolarPhase | undefined;

  if (
    containsAny(text, [
      "late night",
      "midnight",
      "night",
      "3am",
      "2am",
      "after dark",
      "nocturne",
      "\u6df1\u591c",
      "\u534a\u591c",
      "\u591c\u665a",
      "\u51cc\u6668",
    ])
  ) {
    localHourMin = 22;
    localHourMax = 4;
    solarPhase = "night";
  } else if (
    containsAny(text, [
      "morning",
      "sunrise",
      "dawn",
      "breakfast",
      "\u6e05\u6668",
      "\u65e9\u6668",
      "\u65e5\u51fa",
    ])
  ) {
    localHourMin = 5;
    localHourMax = 10;
    solarPhase = "dawn";
  } else if (
    containsAny(text, [
      "sunset",
      "dusk",
      "evening",
      "twilight",
      "\u9ec4\u660f",
      "\u65e5\u843d",
      "\u508d\u665a",
    ])
  ) {
    localHourMin = 17;
    localHourMax = 21;
    solarPhase = "dusk";
  } else if (
    containsAny(text, [
      "sunny",
      "daytime",
      "afternoon",
      "noon",
      "\u767d\u5929",
      "\u5348\u540e",
      "\u9633\u5149",
    ])
  ) {
    localHourMin = 10;
    localHourMax = 17;
    solarPhase = "day";
  }

  const includeLanguages = new Set<string>();
  const excludeLanguages = new Set<string>();

  const wantsForeign = containsAny(text, [
    "foreign",
    "unfamiliar",
    "no english",
    "no chinese",
    "skip known",
    "\u542c\u4e0d\u61c2",
    "\u964c\u751f\u8bed\u8a00",
    "\u4e0d\u8981\u4e2d\u6587",
    "\u4e0d\u8981\u82f1\u6587",
  ]);
  if (wantsForeign) {
    for (const lang of userLanguages) {
      excludeLanguages.add(lang.toLowerCase());
    }
  }

  const wantsLearn = containsAny(text, [
    "learn",
    "practice",
    "study",
    "in ",
    "\u7ec3\u4e60",
    "\u5b66",
    "\u542c",
  ]);
  if (wantsLearn) {
    for (const group of LANGUAGE_LEARN_GROUPS) {
      if (containsAny(text, group.keywords)) {
        includeLanguages.add(group.value);
      }
    }
  }

  return {
    ...(countries.size > 0 ? { countries: [...countries] } : {}),
    ...(tags.size > 0 ? { tags: [...tags] } : {}),
    ...(includeLanguages.size > 0
      ? { includeLanguages: [...includeLanguages] }
      : {}),
    ...(excludeLanguages.size > 0
      ? { excludeLanguages: [...excludeLanguages] }
      : {}),
    ...(localHourMin !== undefined ? { localHourMin } : {}),
    ...(localHourMax !== undefined ? { localHourMax } : {}),
    ...(solarPhase ? { solarPhase } : {}),
  };
}

function isHourInRange(hour: number, min: number, max: number): boolean {
  if (min <= max) return hour >= min && hour <= max;
  // Wraps past midnight (e.g., 22..4).
  return hour >= min || hour <= max;
}

export function applyAiTuneFilter(
  stations: readonly WorldRadioStation[],
  filter: WorldRadioAiTuneFilter,
  now: Date = new Date(),
): WorldRadioStation[] {
  const countrySet = filter.countries?.length
    ? new Set(filter.countries.map((c) => c.toUpperCase()))
    : null;
  const excludeSet = filter.excludeLanguages?.length
    ? new Set(filter.excludeLanguages.map((l) => l.toLowerCase()))
    : null;
  const includeSet = filter.includeLanguages?.length
    ? new Set(filter.includeLanguages.map((l) => l.toLowerCase()))
    : null;
  const tagNeedles = filter.tags?.length
    ? filter.tags.map((t) => t.toLowerCase())
    : null;

  return stations.filter((station) => {
    if (countrySet && !countrySet.has(station.countryCode.toUpperCase())) {
      return false;
    }
    if (excludeSet && station.languages.length > 0) {
      if (station.languages.some((l) => excludeSet.has(l.toLowerCase()))) {
        return false;
      }
    }
    if (includeSet) {
      if (!station.languages.some((l) => includeSet.has(l.toLowerCase()))) {
        return false;
      }
    }
    if (tagNeedles) {
      const stationText =
        `${station.name} ${station.tags.join(" ")}`.toLowerCase();
      if (!tagNeedles.some((needle) => stationText.includes(needle))) {
        return false;
      }
    }
    if (
      filter.localHourMin !== undefined &&
      filter.localHourMax !== undefined
    ) {
      const local = estimateLocalTime(station.lon, now);
      if (
        !isHourInRange(local.hour, filter.localHourMin, filter.localHourMax)
      ) {
        return false;
      }
    } else if (filter.solarPhase) {
      const phase = computeSolarPhase(station.lat, station.lon, now);
      if (phase !== filter.solarPhase) return false;
    }
    return true;
  });
}

export function buildAiTuneChips(
  filter: WorldRadioAiTuneFilter,
): WorldRadioAiTuneChip[] {
  const chips: WorldRadioAiTuneChip[] = [];
  if (filter.localHourMin !== undefined && filter.localHourMax !== undefined) {
    const start = `${String(filter.localHourMin).padStart(2, "0")}:00`;
    const end = `${String(filter.localHourMax).padStart(2, "0")}:00`;
    chips.push({
      id: `hours:${filter.localHourMin}-${filter.localHourMax}`,
      kind: "hours",
      value: `${filter.localHourMin}-${filter.localHourMax}`,
      label: `Local ${start}\u2013${end}`,
    });
  } else if (filter.solarPhase) {
    chips.push({
      id: `solar:${filter.solarPhase}`,
      kind: "solar",
      value: filter.solarPhase,
      label:
        filter.solarPhase.charAt(0).toUpperCase() + filter.solarPhase.slice(1),
    });
  }

  for (const tag of filter.tags ?? []) {
    chips.push({
      id: `tag:${tag}`,
      kind: "tag",
      value: tag,
      label: tag.charAt(0).toUpperCase() + tag.slice(1),
    });
  }

  if (filter.countries && filter.countries.length > 0) {
    const shown = filter.countries.slice(0, 4).join("/");
    const suffix =
      filter.countries.length > 4 ? ` +${filter.countries.length - 4}` : "";
    chips.push({
      id: `country:${filter.countries.join(",")}`,
      kind: "country",
      value: filter.countries.join(","),
      label: `${shown}${suffix}`,
    });
  }

  if (filter.includeLanguages && filter.includeLanguages.length > 0) {
    chips.push({
      id: `include-lang:${filter.includeLanguages.join(",")}`,
      kind: "include-lang",
      value: filter.includeLanguages.join(","),
      label: `Lang ${filter.includeLanguages.map((l) => l.toUpperCase()).join("/")}`,
    });
  }

  if (filter.excludeLanguages && filter.excludeLanguages.length > 0) {
    chips.push({
      id: `exclude-lang:${filter.excludeLanguages.join(",")}`,
      kind: "exclude-lang",
      value: filter.excludeLanguages.join(","),
      label: `Exclude ${filter.excludeLanguages.map((l) => l.toUpperCase()).join("/")}`,
    });
  }

  return chips;
}

export function removeAiTuneChip(
  filter: WorldRadioAiTuneFilter,
  chip: WorldRadioAiTuneChip,
): WorldRadioAiTuneFilter {
  const next: {
    countries?: readonly string[];
    excludeLanguages?: readonly string[];
    includeLanguages?: readonly string[];
    tags?: readonly string[];
    localHourMin?: number;
    localHourMax?: number;
    solarPhase?: WorldRadioSolarPhase;
  } = { ...filter };

  switch (chip.kind) {
    case "hours":
      delete next.localHourMin;
      delete next.localHourMax;
      delete next.solarPhase;
      break;
    case "solar":
      delete next.solarPhase;
      break;
    case "tag":
      next.tags = (filter.tags ?? []).filter((t) => t !== chip.value);
      if (next.tags.length === 0) delete next.tags;
      break;
    case "country":
      delete next.countries;
      break;
    case "include-lang":
      delete next.includeLanguages;
      break;
    case "exclude-lang":
      delete next.excludeLanguages;
      break;
  }
  return next;
}

export function isAiTuneFilterEmpty(filter: WorldRadioAiTuneFilter): boolean {
  return (
    !filter.countries?.length &&
    !filter.excludeLanguages?.length &&
    !filter.includeLanguages?.length &&
    !filter.tags?.length &&
    filter.localHourMin === undefined &&
    filter.localHourMax === undefined &&
    !filter.solarPhase
  );
}

/**
 * Resolves a natural-language tuning prompt via the local-daemon loopback bridge
 * when available, falling back seamlessly to the deterministic client parser.
 */
export async function runAiTuneQuery(
  bridge: WorldRadioBridgeConfig | null,
  prompt: string,
  userLanguages: readonly string[],
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<{
  readonly filter: WorldRadioAiTuneFilter;
  readonly chips: readonly WorldRadioAiTuneChip[];
  readonly viaDaemon: boolean;
}> {
  const nowIso = now.toISOString();
  if (bridge) {
    const remote = await requestWorldRadioAiTune(
      bridge,
      {
        prompt,
        now_utc_iso: nowIso,
        user_languages: userLanguages,
      },
      signal,
    );
    if (remote?.filters) {
      const f = remote.filters;
      const mapped: WorldRadioAiTuneFilter = {
        ...(f.countries?.length ? { countries: f.countries } : {}),
        ...(f.exclude_languages?.length
          ? { excludeLanguages: f.exclude_languages }
          : {}),
        ...(f.include_languages?.length
          ? { includeLanguages: f.include_languages }
          : {}),
        ...(f.tags?.length ? { tags: f.tags } : {}),
        ...(typeof f.local_hour_min === "number"
          ? { localHourMin: f.local_hour_min }
          : {}),
        ...(typeof f.local_hour_max === "number"
          ? { localHourMax: f.local_hour_max }
          : {}),
        ...(f.solar_phase ? { solarPhase: f.solar_phase } : {}),
      };
      if (!isAiTuneFilterEmpty(mapped)) {
        return {
          filter: mapped,
          chips: buildAiTuneChips(mapped),
          viaDaemon: true,
        };
      }
    }
  }

  const localFilter = parseAiTunePrompt(prompt, nowIso, userLanguages);
  return {
    filter: localFilter,
    chips: buildAiTuneChips(localFilter),
    viaDaemon: false,
  };
}
