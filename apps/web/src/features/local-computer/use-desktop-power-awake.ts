import { useCallback, useEffect, useRef, useState } from "react";

import {
  desktopPowerAwake,
  type DesktopPowerAwakeBatterySnapshot,
  type DesktopPowerAwakeBridge,
  type DesktopPowerAwakeEffectiveState,
  type DesktopPowerAwakeMode,
  type DesktopPowerAwakePreferencesPatch,
  type DesktopPowerAwakeStateSnapshot,
} from "@/app/desktop-shell";

interface BridgeRecord {
  state: DesktopPowerAwakeStateSnapshot;
  blockingSessionSeq: number;
}

const DEFAULT_LOW_BATTERY_THRESHOLD_PERCENT = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Normalizes a preload snapshot from `window.lingerDesktop.powerAwake` so
 * missing or malformed nested fields (such as `battery: null` or non-finite
 * battery percentages) never throw inside Settings › General.
 */
export function normalizeDesktopPowerAwakeState(
  raw: unknown,
): DesktopPowerAwakeStateSnapshot | null {
  if (!isRecord(raw)) return null;
  const mode: DesktopPowerAwakeMode =
    raw.mode === "prevent-app-suspension" ||
    raw.mode === "prevent-display-sleep" ||
    raw.mode === "off"
      ? raw.mode
      : "prevent-app-suspension";
  const effectiveState: DesktopPowerAwakeEffectiveState =
    raw.effectiveState === "idle" ||
    raw.effectiveState === "off" ||
    raw.effectiveState === "blocking" ||
    raw.effectiveState === "paused_manual" ||
    raw.effectiveState === "paused_low_battery"
      ? raw.effectiveState
      : mode === "off"
        ? "off"
        : "idle";
  const blockingMode: Exclude<DesktopPowerAwakeMode, "off"> | null =
    raw.blockingMode === "prevent-app-suspension" ||
    raw.blockingMode === "prevent-display-sleep"
      ? raw.blockingMode
      : null;
  const rawBattery = isRecord(raw.battery) ? raw.battery : null;
  const batteryPercent =
    rawBattery &&
    typeof rawBattery.percent === "number" &&
    Number.isFinite(rawBattery.percent)
      ? rawBattery.percent
      : null;
  const battery: DesktopPowerAwakeBatterySnapshot = {
    supported: rawBattery?.supported === true,
    onBattery: rawBattery?.onBattery === true,
    percent: batteryPercent,
    isLow: rawBattery?.isLow === true,
  };
  const lowBatteryThresholdPercent =
    typeof raw.lowBatteryThresholdPercent === "number" &&
    Number.isFinite(raw.lowBatteryThresholdPercent) &&
    raw.lowBatteryThresholdPercent >= 0
      ? Math.trunc(raw.lowBatteryThresholdPercent)
      : DEFAULT_LOW_BATTERY_THRESHOLD_PERCENT;
  const activeRunCount =
    typeof raw.activeRunCount === "number" &&
    Number.isFinite(raw.activeRunCount) &&
    raw.activeRunCount >= 0
      ? Math.trunc(raw.activeRunCount)
      : 0;

  return {
    mode,
    pauseOnLowBattery: raw.pauseOnLowBattery === true,
    lowBatteryThresholdPercent,
    effectiveState,
    blocking: raw.blocking === true,
    blockingMode,
    activeRunCount,
    temporarilyPaused: raw.temporarilyPaused === true,
    battery,
    debouncingRelease: raw.debouncingRelease === true,
    ...(typeof raw.keepOnlineActive === "boolean"
      ? { keepOnlineActive: raw.keepOnlineActive }
      : {}),
  };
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

    try {
      void Promise.resolve(bridge.getState())
        .then((initial) => {
          if (!mounted || receivedPush) return;
          const normalized = normalizeDesktopPowerAwakeState(initial);
          if (!normalized) return;
          const initialRecord = recordState(bridge, normalized);
          setRecord(initialRecord);
        })
        .catch(() => undefined);
    } catch {
      // Degrade cleanly if preload getState throws synchronously.
    }

    let off: unknown;
    if (typeof bridge.onState === "function") {
      try {
        off = bridge.onState((next) => {
          const normalized = normalizeDesktopPowerAwakeState(next);
          if (!normalized) return;
          const nextRecord = recordState(bridge, normalized);
          applyRecord(nextRecord);
        });
      } catch {
        // Degrade cleanly if preload onState throws synchronously.
      }
    }

    return () => {
      mounted = false;
      listeners.delete(applyRecord);
      if (typeof off === "function") {
        try {
          (off as () => void)();
        } catch {
          // Ignore preload unsubscribe errors on unmount.
        }
      }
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
          const normalized = normalizeDesktopPowerAwakeState(next);
          if (normalized) broadcast(bridge, normalized);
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
