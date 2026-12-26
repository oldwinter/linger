import { useEffect, useRef, useState } from "react";

export const POWER_SAVING_STREAM_INTERVAL_MS = 200;

/**
 * Coalesces rapid streaming updates when `throttleActive` is true (e.g. under
 * Power Saving mode) while remaining a zero-timer, zero-extra-render
 * pass-through whenever `throttleActive` is false.
 *
 * When `throttleActive` transitions `true -> false` (stream completes), the
 * final `value` is returned synchronously on that render so tail tokens are
 * never dropped.
 */
export function useThrottledStreamingValue<T>(
  value: T,
  throttleActive: boolean,
  intervalMs: number = POWER_SAVING_STREAM_INTERVAL_MS,
): T {
  const [throttled, setThrottled] = useState<T>(value);
  const [prevActive, setPrevActive] = useState<boolean>(throttleActive);
  const latestRef = useRef<T>(value);
  const lastEmitAtRef = useRef<number>(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasActiveRef = useRef<boolean>(throttleActive);

  if (throttleActive !== prevActive) {
    setPrevActive(throttleActive);
    if (throttleActive) {
      setThrottled(value);
    }
  }

  useEffect(() => {
    latestRef.current = value;
    if (!throttleActive) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      wasActiveRef.current = false;
      lastEmitAtRef.current = 0;
      return;
    }

    if (!wasActiveRef.current) {
      wasActiveRef.current = true;
      lastEmitAtRef.current = Date.now();
      return;
    }

    const now = Date.now();
    const elapsed = now - lastEmitAtRef.current;
    if (elapsed >= intervalMs) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      lastEmitAtRef.current = now;
      setThrottled((prev) => (Object.is(prev, value) ? prev : value));
      return;
    }

    if (timerRef.current === null) {
      const remaining = Math.max(0, intervalMs - elapsed);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        lastEmitAtRef.current = Date.now();
        setThrottled((prev) =>
          Object.is(prev, latestRef.current) ? prev : latestRef.current,
        );
      }, remaining);
    }
  }, [value, throttleActive, intervalMs]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  return throttleActive ? throttled : value;
}
