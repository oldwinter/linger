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
  const expiresAtMs = cache?.expiresAtMs ?? null;
  const ttlSeconds = cache?.ttlSeconds;
  const warningWindowSeconds =
    resolvePromptCacheWarningWindowSeconds(ttlSeconds);

  useEffect(() => {
    if (expiresAtMs === null) return;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    };

    const schedule = () => {
      clearTimers();
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      const current = Date.now();
      setNowMs(current);
      const remainingMs = expiresAtMs - current;
      if (remainingMs <= 0) {
        return;
      }
      const warningWindowMs = warningWindowSeconds * 1000;
      if (!popoverOpen && remainingMs > warningWindowMs) {
        const delayMs = Math.max(25, remainingMs - warningWindowMs + 25);
        timeoutId = setTimeout(() => {
          schedule();
        }, delayMs);
        return;
      }
      intervalId = setInterval(() => {
        const tick = Date.now();
        setNowMs(tick);
        if (tick >= expiresAtMs) {
          clearTimers();
        }
      }, 1000);
    };

    schedule();
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        clearTimers();
      } else {
        schedule();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibility);
    }
    return () => {
      clearTimers();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibility);
      }
    };
  }, [expiresAtMs, popoverOpen, warningWindowSeconds]);

  return computeSnapshot(cache, nowMs);
}
