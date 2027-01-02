import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  isPlainRecord,
  normalizeDesktopIMessageStatus,
  pickEnum,
  readDesktopIMessageBridge,
  type DesktopIMessage,
  type DesktopIMessageAction,
  type DesktopIMessageApi,
  type DesktopIMessageError,
  type DesktopIMessagePatch,
  type DesktopIMessageStatus,
} from "./desktop-imessage";

const VALID_ERRORS = new Set<DesktopIMessageError>([
  "invalid_handle",
  "too_many_handles",
  "failed",
]);

export function normalizeDesktopIMessageError(
  raw: unknown,
): DesktopIMessageError {
  return pickEnum(raw, VALID_ERRORS, "failed");
}

function desktopIMessageApi(): DesktopIMessageApi | undefined {
  const bridge = readDesktopIMessageBridge();
  if (
    !bridge ||
    typeof (bridge as unknown as Record<string, unknown>).set !== "function" ||
    typeof (bridge as unknown as Record<string, unknown>).act !== "function"
  ) {
    return undefined;
  }
  return bridge as unknown as DesktopIMessageApi;
}

// iMessage on this Mac, or undefined in a browser and off macOS. The main
// process checks again on every status read, so the status refreshes on
// mount and whenever the window regains focus (after System Settings).
export function useDesktopIMessage(): DesktopIMessage | undefined {
  const [api] = useState(desktopIMessageApi);
  const [status, setStatus] = useState<DesktopIMessageStatus>();
  const [error, setError] = useState<DesktopIMessageError>();
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);
  const inFlightSetCountRef = useRef(0);
  const epochRef = useRef(0);
  const setSeqRef = useRef(0);
  const appliedSetSeqRef = useRef(0);
  const actSeqRef = useRef(0);
  const inFlightActions = useRef(
    new Map<DesktopIMessageAction, Promise<void>>(),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightSetCountRef.current = 0;
    };
  }, []);

  useEffect(() => {
    if (!api) return;
    let active = true;
    const applyPush = (next: unknown): void => {
      const normalized = normalizeDesktopIMessageStatus(next);
      if (!active || !normalized) return;
      epochRef.current += 1;
      setStatus(normalized);
    };
    const refresh = (): void => {
      const reqEpoch = ++epochRef.current;
      try {
        void Promise.resolve(api.getStatus())
          .then((next) => {
            if (!active || epochRef.current !== reqEpoch) return;
            const normalized = normalizeDesktopIMessageStatus(next);
            if (normalized) setStatus(normalized);
          })
          .catch(() => undefined);
      } catch {
        // Fail closed when the preload bridge throws synchronously.
      }
    };
    refresh();
    let off: unknown;
    try {
      off = api.onStatus(applyPush);
    } catch {
      off = undefined;
    }
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      if (typeof off === "function") {
        try {
          off();
        } catch {
          // Ignore disposer errors during unmount.
        }
      }
    };
  }, [api]);

  const clearError = useCallback(() => {
    if (mountedRef.current) setError(undefined);
  }, []);

  const set = useCallback(
    async (patch: DesktopIMessagePatch): Promise<boolean> => {
      if (!api) return false;
      inFlightSetCountRef.current += 1;
      epochRef.current += 1;
      const mySetSeq = ++setSeqRef.current;
      if (mountedRef.current) {
        setPending(true);
        setError(undefined);
      }
      try {
        const result: unknown = await Promise.resolve(api.set(patch));
        if (!isPlainRecord(result) || result.ok !== true) {
          const rawCode = isPlainRecord(result) ? result.code : undefined;
          if (mountedRef.current && mySetSeq === setSeqRef.current) {
            setError(normalizeDesktopIMessageError(rawCode));
          }
          return false;
        }
        const normalized = normalizeDesktopIMessageStatus(result.status);
        if (!normalized) {
          if (mountedRef.current && mySetSeq === setSeqRef.current) {
            setError("failed");
          }
          return false;
        }
        if (!mountedRef.current || mySetSeq <= appliedSetSeqRef.current) {
          return false;
        }
        appliedSetSeqRef.current = mySetSeq;
        epochRef.current += 1;
        setStatus(normalized);
        if (mySetSeq === setSeqRef.current) {
          setError(undefined);
        }
        return true;
      } catch {
        if (mountedRef.current && mySetSeq === setSeqRef.current) {
          setError("failed");
        }
        return false;
      } finally {
        inFlightSetCountRef.current = Math.max(
          0,
          inFlightSetCountRef.current - 1,
        );
        if (mountedRef.current) {
          setPending(inFlightSetCountRef.current > 0);
        }
      }
    },
    [api],
  );

  const act = useCallback(
    (action: DesktopIMessageAction): Promise<void> => {
      if (!api) return Promise.resolve();
      const existing = inFlightActions.current.get(action);
      if (existing) return existing;
      epochRef.current += 1;
      const startedDuringSet = inFlightSetCountRef.current > 0;
      const startSetSeq = setSeqRef.current;
      const myActSeq = ++actSeqRef.current;
      const canApplyAct = (): boolean =>
        mountedRef.current &&
        !startedDuringSet &&
        inFlightSetCountRef.current === 0 &&
        setSeqRef.current === startSetSeq &&
        myActSeq === actSeqRef.current;
      if (canApplyAct()) setError(undefined);
      let call: Promise<unknown>;
      try {
        call = Promise.resolve(api.act(action));
      } catch {
        if (canApplyAct()) setError("failed");
        return Promise.resolve();
      }
      const promise = call
        .then((next: unknown) => {
          if (!canApplyAct()) return;
          if (isPlainRecord(next) && next.ok === false) {
            setError(normalizeDesktopIMessageError(next.code));
            return;
          }
          const normalized = normalizeDesktopIMessageStatus(next);
          if (!normalized) {
            setError("failed");
            return;
          }
          epochRef.current += 1;
          setStatus(normalized);
          setError(undefined);
        })
        .catch(() => {
          if (canApplyAct()) setError("failed");
        })
        .finally(() => {
          inFlightActions.current.delete(action);
        });
      inFlightActions.current.set(action, promise);
      return promise;
    },
    [api],
  );

  return useMemo(
    () => (api ? { status, error, pending, set, act, clearError } : undefined),
    [api, status, error, pending, set, act, clearError],
  );
}
