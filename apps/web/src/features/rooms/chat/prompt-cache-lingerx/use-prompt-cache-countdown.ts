import { useEffect, useState } from "react";

import {
  resolvePromptCacheWarningWindowSeconds,
  type ResolvedPromptCacheState,
} from "./prompt-cache-model";

export interface PromptCacheCountdownSnapshot {
  readonly remainingSeconds: number;
  readonly inWarningWindow: boolean;
  readonly warningWindowSeconds: number;
  readonly expired: boolean;
}

function computeSnapshot(
  cache: ResolvedPromptCacheState | null,
  nowMs: number,
): PromptCacheCountdownSnapshot {
  if (!cache) {
    return {
      remainingSeconds: 0,
      inWarningWindow: false,
      warningWindowSeconds: 60,
      expired: true,
    };
  }
  const warningWindowSeconds = resolvePromptCacheWarningWindowSeconds(
    cache.ttlSeconds,
  );
  const remainingMs = cache.expiresAtMs - nowMs;
  if (remainingMs <= 0) {
    return {
      remainingSeconds: 0,
      inWarningWindow: false,
      warningWindowSeconds,
      expired: true,
    };
  }
  const remainingSeconds = Math.ceil(remainingMs / 1000);
  return {
    remainingSeconds,
    inWarningWindow: remainingSeconds <= warningWindowSeconds,
    warningWindowSeconds,
    expired: false,
  };
}

/**
 * Tracks a prompt cache expiry timestamp with zero runaway background wakeups:
 * - While the popover is closed and outside the warning window, schedules a
 *   single `setTimeout` aligned to the exact warning-window entry boundary.
 * - While the popover is open or inside the warning window, ticks once per
 *   second, pauses when the tab is hidden, and clears immediately upon expiry
 *   or unmount.
 */
export function usePromptCacheCountdown(
  cache: ResolvedPromptCacheState | null,
  popoverOpen: boolean,
): PromptCacheCountdownSnapshot {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pageVisible, setPageVisible] = useState(
    () =>
      typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  const expiresAtMs = cache?.expiresAtMs ?? null;
  const ttlSeconds = cache?.ttlSeconds;
  const warningWindowSeconds =
    resolvePromptCacheWarningWindowSeconds(ttlSeconds);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleVisibility = () => {
      const visible = document.visibilityState !== "hidden";
      setPageVisible(visible);
      if (visible) {
        setNowMs(Date.now());
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  const snapshot = computeSnapshot(cache, nowMs);
  const needsTick =
    expiresAtMs !== null &&
    pageVisible &&
    !snapshot.expired &&
    (popoverOpen || snapshot.inWarningWindow);
  const needsBoundaryWakeup =
    expiresAtMs !== null &&
    pageVisible &&
    !snapshot.expired &&
    !popoverOpen &&
    !snapshot.inWarningWindow;

  useEffect(() => {
    if (!needsBoundaryWakeup || expiresAtMs === null) return;
    const remainingMs = expiresAtMs - Date.now();
    const delayMs = Math.max(
      25,
      remainingMs - warningWindowSeconds * 1000 + 25,
    );
    const timeoutId = setTimeout(() => {
      setNowMs(Date.now());
    }, delayMs);
    return () => clearTimeout(timeoutId);
  }, [expiresAtMs, needsBoundaryWakeup, warningWindowSeconds]);

  useEffect(() => {
    if (!needsTick || expiresAtMs === null) return;
    const intervalId = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(intervalId);
  }, [expiresAtMs, needsTick]);

  return snapshot;
}
