import { useCallback, useEffect, useRef, useState } from "react";

import {
  desktopPowerAwake,
  type DesktopPowerAwakeBridge,
  type DesktopPowerAwakeMode,
  type DesktopPowerAwakePreferencesPatch,
  type DesktopPowerAwakeStateSnapshot,
} from "@/app/desktop-shell";

const listenersByBridge = new WeakMap<
  DesktopPowerAwakeBridge,
  Set<(state: DesktopPowerAwakeStateSnapshot) => void>
>();
const latestByBridge = new WeakMap<
  DesktopPowerAwakeBridge,
  DesktopPowerAwakeStateSnapshot
>();

function broadcast(
  bridge: DesktopPowerAwakeBridge,
  next: DesktopPowerAwakeStateSnapshot,
) {
  latestByBridge.set(bridge, next);
  const listeners = listenersByBridge.get(bridge);
  if (!listeners) return;
  for (const listener of listeners) listener(next);
}

/**
 * Shared hook synchronizing Smart Power Awake Guard state between Settings,
 * desktop header capsules, and the ambient status bar. Absent in pure Web
 * browsers (returns `available: false` with zero console errors).
 */
export function useDesktopPowerAwake() {
  const [bridge] = useState<DesktopPowerAwakeBridge | undefined>(
    desktopPowerAwake,
  );
  const [state, setState] = useState<
    DesktopPowerAwakeStateSnapshot | undefined
  >(() => (bridge ? latestByBridge.get(bridge) : undefined));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const revision = useRef(0);

  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    let receivedPush = false;

    const apply = (next: DesktopPowerAwakeStateSnapshot) => {
      if (!mounted) return;
      receivedPush = true;
      revision.current += 1;
      setState(next);
      setFailed(false);
    };

    let listeners = listenersByBridge.get(bridge);
    if (!listeners) {
      listeners = new Set();
      listenersByBridge.set(bridge, listeners);
    }
    listeners.add(apply);

    void bridge
      .getState()
      .then((initial) => {
        if (!mounted || receivedPush || !initial) return;
        latestByBridge.set(bridge, initial);
        setState(initial);
      })
      .catch(() => undefined);

    const off =
      typeof bridge.onState === "function"
        ? bridge.onState((next) => {
            if (!next) return;
            latestByBridge.set(bridge, next);
            apply(next);
          })
        : undefined;

    return () => {
      mounted = false;
      listeners.delete(apply);
      off?.();
    };
  }, [bridge]);

  const update = useCallback(
    (patch: DesktopPowerAwakePreferencesPatch) => {
      if (!bridge) return;
      setFailed(false);
      setSaving(true);
      const before = revision.current;
      bridge
        .update(patch)
        .then((next) => {
          if (revision.current !== before) return;
          if (next) broadcast(bridge, next);
        })
        .catch(() => setFailed(true))
        .finally(() => setSaving(false));
    },
    [bridge],
  );

  const setMode = useCallback(
    (mode: DesktopPowerAwakeMode) => {
      update({ mode });
    },
    [update],
  );

  const setPauseOnLowBattery = useCallback(
    (pauseOnLowBattery: boolean) => {
      update({ pauseOnLowBattery });
    },
    [update],
  );

  const setTemporaryPause = useCallback(
    (paused: boolean) => {
      if (!bridge) return;
      setFailed(false);
      setSaving(true);
      const before = revision.current;
      bridge
        .setTemporaryPause(paused)
        .then((next) => {
          if (revision.current !== before) return;
          if (next) broadcast(bridge, next);
        })
        .catch(() => setFailed(true))
        .finally(() => setSaving(false));
    },
    [bridge],
  );

  return {
    available: Boolean(bridge && state),
    state,
    saving,
    failed,
    setMode,
    setPauseOnLowBattery,
    setTemporaryPause,
  };
}
