import { formatCountryName, formatLanguageName } from "./geo-math";
import type { WorldRadioAiTuneChip, WorldRadioSolarPhase } from "./types";

// Repository code is strictly English-only; Simplified Chinese chip labels use \uXXXX escapes.
const ZH_SOLAR_LABELS: Readonly<Record<WorldRadioSolarPhase, string>> = {
  day: "\u767d\u663c",
  night: "\u591c\u5e55",
  dawn: "\u6668\u5149",
  dusk: "\u9ec4\u660f",
};

const ZH_TAG_LABELS: Readonly<Record<string, string>> = {
  jazz: "\u7235\u58eb",
  ambient: "\u6c1b\u56f4",
  classical: "\u53e4\u5178",
  piano: "\u94a2\u7434",
  lofi: "\u4f4e\u4fdd\u771f",
  "lo-fi": "\u4f4e\u4fdd\u771f",
  chill: "\u8212\u7f13",
  chillout: "\u8212\u7f13",
  electronic: "\u7535\u5b50",
  indie: "\u72ec\u7acb",
  folk: "\u6c11\u8c23",
  bossa: "\u6ce2\u8428\u8bfa\u74e6",
  bossanova: "\u6ce2\u8428\u8bfa\u74e6",
  soul: "\u7075\u9b42\u4e50",
  blues: "\u84dd\u8c03",
  rock: "\u6447\u6eda",
  world: "\u4e16\u754c\u97f3\u4e50",
  news: "\u65b0\u95fb",
  talk: "\u8bbf\u8c08",
  night: "\u6df1\u591c",
  lounge: "\u9152\u5eca",
  acoustic: "\u539f\u58f0",
  instrumental: "\u5668\u4e50",
  pop: "\u6d41\u884c",
  study: "\u4e13\u6ce8",
  focus: "\u4e13\u6ce8",
  sleep: "\u52a9\u7720",
  calm: "\u5b89\u9759",
  relax: "\u653e\u677e",
  downtempo: "\u7f13\u62cd",
  synth: "\u5408\u6210\u5668",
  house: "\u6d69\u5ba4",
  techno: "\u94c1\u514b\u8bfa",
  funk: "\u653e\u514b",
  rnb: "\u8282\u594f\u5e03\u9c81\u65af",
  fado: "\u6cd5\u6735",
  samba: "\u6851\u5df4",
  opera: "\u6b4c\u5267",
  soundtrack: "\u539f\u58f0\u5e26",
  retro: "\u590d\u53e4",
  oldies: "\u6000\u65e7",
  eclectic: "\u591a\u5143",
  alternative: "\u53e6\u7c7b",
  swing: "\u6447\u6446",
  bebop: "\u6bd4\u6ce2\u666e",
  baroque: "\u5df4\u6d1b\u514b",
  symphony: "\u4ea4\u54cd",
  orchestra: "\u7ba1\u5f26\u4e50",
  drone: "\u55e1\u9e23",
  atmospheric: "\u7a7a\u7075",
  beats: "\u8282\u62cd",
  hiphop: "\u563b\u54c8",
  reggae: "\u96f7\u9b3c",
  country: "\u4e61\u6751",
  metal: "\u91d1\u5c5e",
  dance: "\u821e\u66f2",
  meditation: "\u51a5\u60f3",
  latin: "\u62c9\u4e01",
  smooth: "\u67d4\u548c",
  vocal: "\u4eba\u58f0",
  disco: "\u8fea\u65af\u79d1",
  celtic: "\u51ef\u5c14\u7279",
  flamenco: "\u5f17\u62c9\u95e8\u6208",
  chanson: "\u9999\u9882",
  citypop: "\u57ce\u5e02\u6d41\u884c",
  cafe: "\u5496\u5561\u9986",
  rain: "\u96e8\u58f0",
};

function isZhLocale(locale: string): boolean {
  return locale.trim().toLowerCase().startsWith("zh");
}

function capitalizeAscii(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function formatLanguageCodeForChip(code: string, locale: string): string {
  const base = code.trim().toLowerCase().split("-")[0] ?? "";
  if (!base) return code.trim().toUpperCase();
  return isZhLocale(locale)
    ? formatLanguageName(base, locale)
    : base.toUpperCase();
}

export function formatAiTuneHoursLabel(
  hourMin: number,
  hourMax: number,
  locale = "en",
): string {
  const start = `${String(hourMin).padStart(2, "0")}:00`;
  const end = `${String(hourMax).padStart(2, "0")}:00`;
  const prefix = isZhLocale(locale) ? "\u5f53\u5730" : "Local";
  return `${prefix} ${start}\u2013${end}`;
}

export function formatAiTuneSolarLabel(
  phase: WorldRadioSolarPhase,
  locale = "en",
): string {
  return isZhLocale(locale) ? ZH_SOLAR_LABELS[phase] : capitalizeAscii(phase);
}

export function formatAiTuneTagLabel(tag: string, locale = "en"): string {
  const normalized = tag.trim().toLowerCase();
  if (isZhLocale(locale)) {
    const mapped = ZH_TAG_LABELS[normalized];
    if (mapped) return mapped;
  }
  return capitalizeAscii(tag.trim());
}

export function formatAiTuneCountriesLabel(
  countries: readonly string[],
  locale = "en",
): string {
  const zh = isZhLocale(locale);
  const shown = countries
    .slice(0, 4)
    .map((cc) => (zh ? formatCountryName(cc, locale) : cc.toUpperCase()))
    .join("/");
  const suffix = countries.length > 4 ? ` +${countries.length - 4}` : "";
  return `${shown}${suffix}`;
}

export function formatAiTuneLanguagesLabel(
  kind: "include-lang" | "exclude-lang",
  languages: readonly string[],
  locale = "en",
): string {
  const zh = isZhLocale(locale);
  const prefix =
    kind === "include-lang"
      ? zh
        ? "\u8bed\u79cd"
        : "Lang"
      : zh
        ? "\u6392\u9664"
        : "Exclude";
  const list = languages
    .map((lang) => formatLanguageCodeForChip(lang, locale))
    .join("/");
  return `${prefix} ${list}`;
}

/** Formats an existing AI-tune filter chip for the active UI locale (`zh-CN` / `en`). */
export function formatAiTuneChipLabel(
  chip: WorldRadioAiTuneChip,
  locale = "en",
): string {
  switch (chip.kind) {
    case "hours": {
      const [rawMin, rawMax] = chip.value.split("-");
      const min = Number(rawMin);
      const max = Number(rawMax);
      if (Number.isFinite(min) && Number.isFinite(max)) {
        return formatAiTuneHoursLabel(min, max, locale);
      }
      return chip.label;
    }
    case "solar": {
      if (
        chip.value === "day" ||
        chip.value === "night" ||
        chip.value === "dawn" ||
        chip.value === "dusk"
      ) {
        return formatAiTuneSolarLabel(chip.value, locale);
      }
      return chip.label;
    }
    case "tag":
      return formatAiTuneTagLabel(chip.value, locale);
    case "country": {
      const codes = chip.value
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      return codes.length > 0
        ? formatAiTuneCountriesLabel(codes, locale)
        : chip.label;
    }
    case "include-lang":
    case "exclude-lang": {
      const langs = chip.value
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean);
      return langs.length > 0
        ? formatAiTuneLanguagesLabel(chip.kind, langs, locale)
        : chip.label;
    }
  }
}
