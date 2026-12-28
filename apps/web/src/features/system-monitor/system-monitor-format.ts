import { formatLocale, type Language } from "@/i18n/language";

const GIB_BYTES = 1024 ** 3;
const MIB_BYTES = 1024 ** 2;

const numberFormatters = new Map<string, Intl.NumberFormat>();

function getNumberFormat(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}:${digits}`;
  let formatter = numberFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      maximumFractionDigits: digits,
      minimumFractionDigits: digits,
    });
    numberFormatters.set(key, formatter);
  }
  return formatter;
}

export type PositiveMemoryDisplay =
  | { readonly unit: "GB"; readonly value: number }
  | { readonly unit: "MB"; readonly value: number };

/**
 * Splits a byte size into GB or MB so non-zero small footprints (for example
 * 32 MiB) never round down to `0 GB` across Local Models and Hardware Monitor.
 */
export function computePositiveMemoryDisplay(
  bytes: number,
): PositiveMemoryDisplay {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return { unit: "GB", value: 0 };
  }
  const gib = bytes / GIB_BYTES;
  if (gib < 0.1) {
    return {
      unit: "MB",
      value: Math.max(1, Math.round(bytes / MIB_BYTES)),
    };
  }
  return { unit: "GB", value: gib };
}

export function formatGiB(
  bytes: number | null | undefined,
  language: Language = "en",
): string {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  if (bytes <= 0) return "0 GB";
  const locale = formatLocale(language);
  const display = computePositiveMemoryDisplay(bytes);
  if (display.unit === "MB") {
    return `${getNumberFormat(locale, 0).format(display.value)} MB`;
  }
  const digits = display.value >= 100 ? 0 : 1;
  return `${getNumberFormat(locale, digits).format(display.value)} GB`;
}

export function formatMs(
  ms: number | null | undefined,
  language: Language = "en",
): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const locale = formatLocale(language);
  if (ms >= 1000) {
    return `${getNumberFormat(locale, 2).format(ms / 1000)}s`;
  }
  return `${getNumberFormat(locale, 0).format(ms)}ms`;
}

export function formatRate(
  value: number | null | undefined,
  language: Language = "en",
): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const locale = formatLocale(language);
  const digits = value >= 100 ? 0 : 1;
  return getNumberFormat(locale, digits).format(value);
}

export function formatInteger(
  value: number | null | undefined,
  language: Language = "en",
): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return getNumberFormat(formatLocale(language), 0).format(value);
}

export function formatPercent(
  value: number | null | undefined,
  language: Language = "en",
): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${getNumberFormat(formatLocale(language), 0).format(value)}%`;
}

export function formatDurationCompact(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return "—";
  const rounded = Math.max(0, Math.round(sec));
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return m > 0 ? `${m}m ${s.toString().padStart(2, "0")}s` : `${s}s`;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asFiniteNumber(value: unknown): number | null {
  return finiteNumber(value);
}

export function formatTokenCapacity(tokens: number | null | undefined): string {
  const safe = finiteNumber(tokens);
  if (safe == null) return "\u2014";
  if (safe >= 1024) {
    return `${Math.round(safe / 1024)}K`;
  }
  return String(Math.max(0, Math.round(safe)));
}

export function clampPct(value: number | null | undefined): number {
  const safe = finiteNumber(value);
  if (safe == null) return 0;
  return Math.min(100, Math.max(0, safe));
}
