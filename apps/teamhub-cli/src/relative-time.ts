import { echo, invalidFlag } from "./input-issues.js";

const relativeDurationPattern =
  /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/iu;

export const MIN_RELATIVE_DURATION_SECONDS = 60;
export const MAX_RELATIVE_DURATION_SECONDS = 365 * 24 * 3600;

/**
 * Parses a human-friendly relative duration such as "30m", "2h", "1h30m",
 * "2d", or "2w" into whole seconds within [1m, 365d].
 */
export function parseRelativeDurationSeconds(
  raw: string,
  flagName: string,
): number {
  const trimmed = raw.trim().toLowerCase();
  const match = relativeDurationPattern.exec(trimmed);
  if (
    !match ||
    (!match[1] && !match[2] && !match[3] && !match[4] && !match[5])
  ) {
    throw invalidFlag(
      flagName,
      "invalid_format",
      `expected a relative duration such as 30m, 2h, 1h30m, 2d, or 2w; got ${echo(raw)}.`,
    );
  }
  const weeks = Number(match[1] ?? "0");
  const days = Number(match[2] ?? "0");
  const hours = Number(match[3] ?? "0");
  const minutes = Number(match[4] ?? "0");
  const seconds = Number(match[5] ?? "0");
  const totalSeconds =
    weeks * 7 * 86_400 + days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
  if (
    !Number.isSafeInteger(totalSeconds) ||
    totalSeconds < MIN_RELATIVE_DURATION_SECONDS ||
    totalSeconds > MAX_RELATIVE_DURATION_SECONDS
  ) {
    throw invalidFlag(
      flagName,
      "out_of_range",
      `expected duration between 1m and 365d; got ${echo(raw)}.`,
    );
  }
  return totalSeconds;
}

/**
 * Validates an IANA timezone name, throwing a structured CLI error if invalid.
 */
export function validateIanaTimeZone(raw: string, flagName: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidFlag(
      flagName,
      "invalid_value",
      "expected a valid IANA timezone such as Asia/Shanghai or UTC.",
    );
  }
  try {
    Intl.DateTimeFormat("en-US", { timeZone: trimmed });
  } catch {
    throw invalidFlag(
      flagName,
      "invalid_value",
      `expected a valid IANA timezone such as Asia/Shanghai or UTC; got ${echo(raw)}.`,
    );
  }
  return trimmed;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatOffset(offsetMinutes: number): string {
  if (offsetMinutes === 0) return "Z";
  const sign = offsetMinutes > 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return `${sign}${pad2(hours)}:${pad2(minutes)}`;
}

/**
 * Formats an instant as RFC 3339 with the exact numeric offset of the given
 * IANA timezone, or the host's local timezone when timeZone is omitted.
 */
export function formatRfc3339InTimeZone(date: Date, timeZone?: string): string {
  const truncated = new Date(Math.floor(date.getTime() / 1000) * 1000);
  const resolvedZone =
    timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(truncated).map((part) => [part.type, part.value]),
  );
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);

  const wallAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsetMinutes = Math.round(
    (wallAsUtcMs - truncated.getTime()) / 60_000,
  );
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}${formatOffset(offsetMinutes)}`;
}

/**
 * Resolves a relative duration flag (e.g. --in 30m or --for 2d) into an RFC
 * 3339 timestamp with explicit timezone offset.
 */
export function resolveRelativeRfc3339(
  rawDuration: string,
  flagName: string,
  timeZone?: string,
  now: Date = new Date(),
): string {
  const validatedZone =
    timeZone !== undefined
      ? validateIanaTimeZone(timeZone, "--timezone")
      : undefined;
  const seconds = parseRelativeDurationSeconds(rawDuration, flagName);
  const target = new Date(now.getTime() + seconds * 1000);
  return formatRfc3339InTimeZone(target, validatedZone);
}
