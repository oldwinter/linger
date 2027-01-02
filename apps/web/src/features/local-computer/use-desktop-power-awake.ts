import { useCallback, useEffect, useRef, useState } from "react";

import {
  desktopPowerAwake,
  type DesktopPowerAwakeBridge,
  type DesktopPowerAwakeMode,
  type DesktopPowerAwakePreferencesPatch,
  type DesktopPowerAwakeStateSnapshot,
} from "@/app/desktop-shell";

interface BridgeRecord {
  state: DesktopPowerAwakeStateSnapshot;
  blockingSessionSeq: number;
}

const listenersByBridge = new WeakMap<
  DesktopPowerAwakeBridge,
  Set<(record: BridgeRecord) => void>
>();
const latestByBridge = new WeakMap<DesktopPowerAwakeBridge, BridgeRecord>();

function recordState(
  bridge: DesktopPowerAwakeBridge,
  next: DesktopPowerAwakeStateSnapshot,
): BridgeRecord {
  const prev = latestByBridge.get(bridge);
  const wasBlocking = prev?.state.effectiveState === "blocking";
  const isBlocking = next.effectiveState === "blocking";
  const blockingSessionSeq =
    isBlocking && !wasBlocking
      ? (prev?.blockingSessionSeq ?? 0) + 1
      : (prev?.blockingSessionSeq ?? (isBlocking ? 1 : 0));
  const record: BridgeRecord = { state: next, blockingSessionSeq };
  latestByBridge.set(bridge, record);
  return record;
}

function broadcast(
  bridge: DesktopPowerAwakeBridge,
  next: DesktopPowerAwakeStateSnapshot,
) {
  const record = recordState(bridge, next);
  const listeners = listenersByBridge.get(bridge);
  if (!listeners) return;
  for (const listener of listeners) listener(record);
}

/**
 * Shared hook synchronizing Smart Power Awake Guard state between Settings and
 * desktop header capsules. Absent in pure Web browsers (returns
 * `available: false` with zero console errors).
 */
export function useDesktopPowerAwake() {
  const [bridge] = useState<DesktopPowerAwakeBridge | undefined>(
    desktopPowerAwake,
  );
  const [record, setRecord] = useState<BridgeRecord | undefined>(() =>
    bridge ? latestByBridge.get(bridge) : undefined,
  );
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const revision = useRef(0);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      savingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    let receivedPush = false;

    const applyRecord = (nextRecord: BridgeRecord) => {
      if (!mounted) return;
      receivedPush = true;
      revision.current += 1;
      setRecord(nextRecord);
      setFailed(false);
    };

    let listeners = listenersByBridge.get(bridge);
    if (!listeners) {
      listeners = new Set();
      listenersByBridge.set(bridge, listeners);
    }
    listeners.add(applyRecord);

    void bridge
      .getState()
      .then((initial) => {
        if (!mounted || receivedPush || !initial) return;
        const initialRecord = recordState(bridge, initial);
        setRecord(initialRecord);
      })
      .catch(() => undefined);

    const off =
      typeof bridge.onState === "function"
        ? bridge.onState((next) => {
            if (!next) return;
            const nextRecord = recordState(bridge, next);
            applyRecord(nextRecord);
          })
        : undefined;

    return () => {
      mounted = false;
      listeners.delete(applyRecord);
      off?.();
    };
  }, [bridge]);

  const runWrite = useCallback(
    (
      task: (
        activeBridge: DesktopPowerAwakeBridge,
      ) => Promise<DesktopPowerAwakeStateSnapshot>,
    ) => {
      if (!bridge || savingRef.current) return;
      savingRef.current = true;
      setFailed(false);
      setSaving(true);
      const before = revision.current;
      let pending: Promise<DesktopPowerAwakeStateSnapshot>;
      try {
        pending = Promise.resolve(task(bridge));
      } catch {
        savingRef.current = false;
        if (mountedRef.current) {
          setFailed(true);
          setSaving(false);
        }
        return;
      }
      void pending
        .then((next) => {
          if (revision.current !== before) return;
          if (next) broadcast(bridge, next);
        })
        .catch(() => {
          if (mountedRef.current) setFailed(true);
        })
        .finally(() => {
          savingRef.current = false;
          if (mountedRef.current) setSaving(false);
        });
    },
    [bridge],
  );

  const update = useCallback(
    (patch: DesktopPowerAwakePreferencesPatch) => {
      runWrite((activeBridge) => activeBridge.update(patch));
    },
    [runWrite],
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
      runWrite((activeBridge) => activeBridge.setTemporaryPause(paused));
    },
    [runWrite],
  );

  const state = record?.state;
  const blockingSessionSeq = record?.blockingSessionSeq ?? 0;

  return {
    available: Boolean(bridge && state),
    state,
    blockingSessionSeq,
    saving,
    failed,
    setMode,
    setPauseOnLowBattery,
    setTemporaryPause,
  };
}
