import { useEffect, useState } from "react";

const SECOND_MS = 1_000;
const MINUTE_SECONDS = 60;
const HOUR_MINUTES = 60;
const DAY_HOURS = 24;
const DEFAULT_CLOCK_INTERVAL_MS = 60_000;

/**
 * Formats a compact relative age for sidebar activity labels (`<1m`, `5m`,
 * `2h`, `3d`). Sub-minute timestamps intentionally read `<1m` rather than
 * ticking seconds so a low-frequency minute clock stays honest and calm.
 */
export function formatRelativeActivityTime(
  isoTimestamp: string | undefined,
  nowMs: number,
): string {
  if (!isoTimestamp) return "";
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return "";
  const elapsedSec = Math.max(0, Math.floor((nowMs - parsed) / SECOND_MS));
  if (elapsedSec < MINUTE_SECONDS) return "<1m";
  const mins = Math.floor(elapsedSec / MINUTE_SECONDS);
  if (mins < HOUR_MINUTES) return `${mins}m`;
  const hours = Math.floor(mins / HOUR_MINUTES);
  if (hours < DAY_HOURS) return `${hours}h`;
  return `${Math.floor(hours / DAY_HOURS)}d`;
}

const MAX_FORMATTER_CACHE_SIZE = 32;
const relativeTitleFormatters = new Map<string, Intl.DateTimeFormat>();

function getRelativeTitleFormatter(
  locale: string,
  sameYear: boolean,
): Intl.DateTimeFormat {
  const key = `${locale}|${sameYear ? "same" : "diff"}`;
  const cached = relativeTitleFormatters.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  if (relativeTitleFormatters.size >= MAX_FORMATTER_CACHE_SIZE) {
    relativeTitleFormatters.clear();
  }
  relativeTitleFormatters.set(key, formatter);
  return formatter;
}

/**
 * Formats a full localized tooltip for a compact relative timestamp using the
 * active UI locale.
 */
export function formatRelativeActivityTitle(
  isoTimestamp: string | undefined,
  locale: string,
  nowMs: number,
): string | undefined {
  if (!isoTimestamp) return undefined;
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return undefined;
  const date = new Date(parsed);
  const sameYear = date.getFullYear() === new Date(nowMs).getFullYear();
  try {
    return getRelativeTitleFormatter(locale, sameYear).format(date);
  } catch {
    return date.toLocaleString();
  }
}

/**
 * Shared low-frequency wall clock for sidebar relative timestamps. Pauses while
 * the tab is hidden and refreshes immediately when the tab becomes visible.
 */
export function useRelativeTimeClock(
  intervalMs = DEFAULT_CLOCK_INTERVAL_MS,
): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let timer: number | undefined;

    function start() {
      if (timer !== undefined) return;
      timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    }

    function stop() {
      if (timer === undefined) return;
      window.clearInterval(timer);
      timer = undefined;
    }

    function onVisibilityChange() {
      if (document.hidden) {
        stop();
      } else {
        setNow(Date.now());
        start();
      }
    }

    if (!document.hidden) {
      start();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [intervalMs]);

  return now;
}
