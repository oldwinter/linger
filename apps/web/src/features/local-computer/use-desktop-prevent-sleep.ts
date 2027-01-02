import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Invokes a synchronous-or-async Electron preload bridge method safely,
 * converting synchronous throws into rejected promises so callers share one
 * async error and cleanup path without duplicating try/catch blocks.
 */
export function invokeBridge<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Subscribes to an Electron preload bridge listener safely and returns an
 * idempotent cleanup that ignores non-function or throwing unsubscribes.
 */
export function subscribeBridge(fn: () => unknown): () => void {
  let off: unknown;
  try {
    off = fn();
  } catch {
    // Degrade cleanly if preload subscription throws synchronously.
  }
  return () => {
    if (typeof off === "function") {
      try {
        (off as () => void)();
      } catch {
        // Ignore preload unsubscribe errors on unmount.
      }
    }
  };
}

// The desktop app's settings bridge (`window.lingerDesktop.settings`); absent
// in a browser and missing `preventSleep` in desktop builds that predate it.
export interface DesktopSettingsSnapshot {
  readonly preventSleep?: boolean;
  readonly closedLid?: "off" | "starting" | "active" | "failed";
}

export interface DesktopSettingsApi {
  get(): Promise<DesktopSettingsSnapshot>;
  set(patch: { preventSleep: boolean }): Promise<DesktopSettingsSnapshot>;
  onChange?(callback: (settings: DesktopSettingsSnapshot) => void): () => void;
}

const syncListenersByApi = new WeakMap<
  DesktopSettingsApi,
  Set<(value: DesktopSettingsSnapshot) => void>
>();

function desktopSettingsApi(): DesktopSettingsApi | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { settings?: DesktopSettingsApi } })
        .lingerDesktop?.settings;
}

function notifyLocalListeners(
  api: DesktopSettingsApi,
  value: DesktopSettingsSnapshot,
) {
  const listeners = syncListenersByApi.get(api);
  if (!listeners) return;
  for (const listener of listeners) listener(value);
}

/**
 * General and the tray share one desktop preference. A helper status
 * event can arrive before the older settings write response.
 */
export function useDesktopPreventSleep() {
  const [api] = useState(desktopSettingsApi);
  const [settings, setSettings] = useState<DesktopSettingsSnapshot>();
  const revision = useRef(0);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      savingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof api?.get !== "function" || typeof api.set !== "function") return;
    let active = true;
    let receivedUpdate = false;
    const applyUpdate = (value: DesktopSettingsSnapshot) => {
      if (!active) return;
      receivedUpdate = true;
      revision.current++;
      setSettings(value);
      setFailed(false);
    };

    let listeners = syncListenersByApi.get(api);
    if (!listeners) {
      listeners = new Set();
      syncListenersByApi.set(api, listeners);
    }
    listeners.add(applyUpdate);

    void invokeBridge(() => api.get())
      .then((next) => {
        if (
          active &&
          !receivedUpdate &&
          typeof next?.preventSleep === "boolean"
        ) {
          setSettings(next);
        }
      })
      .catch(() => undefined);

    const off = subscribeBridge(() =>
      api.onChange?.((next) => {
        if (typeof next?.preventSleep === "boolean") {
          applyUpdate(next);
        }
      }),
    );

    return () => {
      active = false;
      listeners.delete(applyUpdate);
      off();
    };
  }, [api]);

  const toggle = useCallback(
    (next: boolean) => {
      if (typeof api?.set !== "function" || savingRef.current) return;
      savingRef.current = true;
      setFailed(false);
      setSaving(true);
      const before = revision.current;
      void invokeBridge(() => api.set({ preventSleep: next }))
        .then((updated) => {
          if (revision.current !== before) return;
          notifyLocalListeners(
            api,
            typeof updated?.preventSleep === "boolean"
              ? updated
              : { preventSleep: next },
          );
        })
        .catch(() => {
          if (mountedRef.current) setFailed(true);
        })
        .finally(() => {
          savingRef.current = false;
          if (mountedRef.current) setSaving(false);
        });
    },
    [api],
  );

  const available =
    settings?.preventSleep !== undefined && typeof api?.set === "function";

  return {
    available,
    failed,
    preventSleep: settings?.preventSleep ?? false,
    closedLid: settings?.closedLid,
    saving,
    toggle,
  };
}
