import { useCallback, useEffect, useRef, useState } from "react";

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

    try {
      void Promise.resolve(api.get())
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
    } catch {
      // Degrade cleanly if preload settings.get throws synchronously.
    }

    let off: unknown;
    if (typeof api.onChange === "function") {
      try {
        off = api.onChange((next) => {
          if (typeof next?.preventSleep === "boolean") {
            applyUpdate(next);
          }
        });
      } catch {
        // Degrade cleanly if preload settings.onChange throws synchronously.
      }
    }

    return () => {
      active = false;
      listeners.delete(applyUpdate);
      if (typeof off === "function") {
        try {
          (off as () => void)();
        } catch {
          // Ignore preload unsubscribe errors on unmount.
        }
      }
    };
  }, [api]);

  const toggle = useCallback(
    (next: boolean) => {
      if (typeof api?.set !== "function" || savingRef.current) return;
      savingRef.current = true;
      setFailed(false);
      setSaving(true);
      const before = revision.current;
      let pending: Promise<DesktopSettingsSnapshot>;
      try {
        pending = Promise.resolve(api.set({ preventSleep: next }));
      } catch {
        savingRef.current = false;
        if (mountedRef.current) {
          setFailed(true);
          setSaving(false);
        }
        return;
      }
      void pending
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
