import { useCallback, useEffect, useRef, useState } from "react";

import { writeClipboardText } from "@/lib/clipboard";

const COPIED_FEEDBACK_MS = 1_500;

export type HerdrCopyStatus = "idle" | "copied" | "failed";

export interface HerdrCopyState {
  readonly status: HerdrCopyStatus;
  readonly target: string | null;
}

const IDLE_STATE: HerdrCopyState = { status: "idle", target: null };

/**
 * Shared clipboard hook for herdr-core surfaces. Routes writes through
 * `writeClipboardText` (including its execCommand fallback), clears timers on
 * unmount or retry, ignores stale completions from superseded clicks, and
 * surfaces failures so callers render an accessible alert instead of swallowing
 * rejections.
 */
export function useHerdrClipboard() {
  const [state, setState] = useState<HerdrCopyState>(IDLE_STATE);
  const timerRef = useRef<number | null>(null);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const reset = useCallback(() => {
    requestIdRef.current += 1;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setState(IDLE_STATE);
  }, []);

  const copy = useCallback((value: string, target: string = value) => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setState(IDLE_STATE);
    void writeClipboardText(value)
      .then(() => {
        if (!mountedRef.current || requestIdRef.current !== requestId) return;
        setState({ status: "copied", target });
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (!mountedRef.current || requestIdRef.current !== requestId) return;
          setState(IDLE_STATE);
        }, COPIED_FEEDBACK_MS);
      })
      .catch(() => {
        if (!mountedRef.current || requestIdRef.current !== requestId) return;
        setState({ status: "failed", target });
      });
  }, []);

  return {
    copy,
    reset,
    state,
  };
}
