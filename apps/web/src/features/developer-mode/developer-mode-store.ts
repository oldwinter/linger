import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  desktopDeveloperMode,
  invokeBridge,
  subscribeBridge,
  type DesktopDeveloperModeBridge,
  type DesktopDeveloperModePatch,
  type DesktopOpenDevToolsResult,
} from "@/app/desktop-shell";

import {
  CLIENT_ID_STORAGE_KEY,
  DEVELOPER_MODE_STORAGE_KEY,
  isValidCdpPort,
  makeDesktopPendingState,
  makeWebFallbackState,
  normalizeDesktopDeveloperModeState,
  resetCachedWebClientId,
  writeWebDeveloperModeEnabled,
  type DeveloperModeState,
} from "./developer-mode-normalize";

export {
  CLIENT_ID_STORAGE_KEY,
  DEFAULT_CDP_PORT,
  DEVELOPER_MODE_STORAGE_KEY,
  formatCdpAddress,
  getOrCreateWebClientId,
  isValidCdpPort,
  MAX_CDP_PORT,
  MIN_CDP_PORT,
  type DeveloperModeLoadStatus,
  type DeveloperModeState,
} from "./developer-mode-normalize";

function hasDesktopHost(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean((window as { lingerDesktop?: unknown }).lingerDesktop);
}

// Single module-level external store so all subscribers share one subscription,
// never write Web UUIDs on Desktop, and ignore stale async getState responses.
let currentState: DeveloperModeState | undefined;
let stateRevision = 0;
let fetchGeneration = 0;
let activeBridge: DesktopDeveloperModeBridge | undefined;
let desktopUnsubscribe: (() => void) | undefined;
let storageListenerAttached = false;
let initializedForDesktop: boolean | undefined;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function publishState(next: DeveloperModeState): void {
  stateRevision += 1;
  currentState = next;
  notifyListeners();
}

function ensureInitialSnapshot(): DeveloperModeState {
  const desktopHost = hasDesktopHost();
  if (currentState !== undefined && initializedForDesktop === desktopHost) {
    return currentState;
  }
  initializedForDesktop = desktopHost;
  if (desktopHost) {
    const bridge = desktopDeveloperMode();
    currentState = makeDesktopPendingState(bridge ? "loading" : "error");
    return currentState;
  }
  currentState = makeWebFallbackState();
  return currentState;
}

function bindDesktopBridge(bridge: DesktopDeveloperModeBridge): void {
  desktopUnsubscribe?.();
  activeBridge = bridge;
  desktopUnsubscribe = subscribeBridge(() =>
    bridge.onState((next) => {
      try {
        if (activeBridge !== bridge) return;
        const normalized = normalizeDesktopDeveloperModeState(next);
        if (normalized.loadStatus === "ready") publishState(normalized);
      } catch {
        // Absorb unexpected preload push errors.
      }
    }),
  );
}

function fetchDesktopState(bridge: DesktopDeveloperModeBridge): void {
  const requestGeneration = ++fetchGeneration;
  const requestRevision = stateRevision;
  const apply = (next: DeveloperModeState) => {
    if (
      fetchGeneration === requestGeneration &&
      stateRevision === requestRevision &&
      activeBridge === bridge
    ) {
      publishState(next);
    }
  };
  void invokeBridge(() => bridge.getState())
    .then((next) => {
      apply(normalizeDesktopDeveloperModeState(next));
    })
    .catch(() => {
      apply(makeDesktopPendingState("error"));
    });
}

function teardownDesktopBridge(): void {
  stateRevision += 1;
  fetchGeneration += 1;
  desktopUnsubscribe?.();
  desktopUnsubscribe = undefined;
  activeBridge = undefined;
}

function onWindowStorage(event: StorageEvent): void {
  if (hasDesktopHost()) return;
  if (
    event.key === DEVELOPER_MODE_STORAGE_KEY ||
    event.key === CLIENT_ID_STORAGE_KEY ||
    event.key === null
  ) {
    if (event.key === CLIENT_ID_STORAGE_KEY || event.key === null) {
      resetCachedWebClientId();
    }
    publishState(makeWebFallbackState());
  }
}

function ensureExternalSubscriptions(): void {
  if (hasDesktopHost()) {
    const bridge = desktopDeveloperMode();
    if (!bridge) {
      if (currentState?.loadStatus !== "error" || !currentState.isDesktop) {
        publishState(makeDesktopPendingState("error"));
      }
      return;
    }
    if (activeBridge !== bridge) {
      bindDesktopBridge(bridge);
      fetchDesktopState(bridge);
    }
  } else {
    teardownDesktopBridge();
    if (!storageListenerAttached && typeof window !== "undefined") {
      storageListenerAttached = true;
      window.addEventListener("storage", onWindowStorage);
    }
  }
}

function teardownExternalSubscriptions(): void {
  teardownDesktopBridge();
  if (storageListenerAttached && typeof window !== "undefined") {
    storageListenerAttached = false;
    window.removeEventListener("storage", onWindowStorage);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  ensureExternalSubscriptions();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      teardownExternalSubscriptions();
    }
  };
}

export function getDeveloperModeSnapshot(): DeveloperModeState {
  return ensureInitialSnapshot();
}

export function retryDeveloperModeLoad(): void {
  if (!hasDesktopHost()) {
    publishState(makeWebFallbackState());
    return;
  }
  const bridge = desktopDeveloperMode();
  if (!bridge) {
    publishState(makeDesktopPendingState("error"));
    return;
  }
  if (activeBridge !== bridge) {
    bindDesktopBridge(bridge);
  }
  publishState(makeDesktopPendingState("loading"));
  fetchDesktopState(bridge);
}

/**
 * Safety rule for Simple Mode visibility: hide Developer Mode in Simple Mode
 * when completely inactive and healthy, but force visibility whenever
 * Developer Mode or Local Automation (CDP) is enabled/listening OR when
 * Desktop IPC failed to load so active or broken debug surfaces are never hidden.
 */
export function shouldShowDeveloperModeSection(options: {
  readonly isSimpleMode: boolean;
  readonly state: Pick<
    DeveloperModeState,
    "enabled" | "cdpEnabled" | "cdpRuntime" | "loadStatus"
  >;
}): boolean {
  if (!options.isSimpleMode) return true;
  return (
    options.state.enabled ||
    options.state.cdpEnabled ||
    Boolean(options.state.cdpRuntime?.active) ||
    options.state.loadStatus === "error"
  );
}

/** Resets cached module state for deterministic unit tests. */
export function resetDeveloperModeStoreForTest(): void {
  teardownExternalSubscriptions();
  resetCachedWebClientId();
  currentState = undefined;
  initializedForDesktop = undefined;
  stateRevision = 0;
  fetchGeneration = 0;
  listeners.clear();
}

export function useDeveloperModeStore() {
  const state = useSyncExternalStore(
    subscribe,
    getDeveloperModeSnapshot,
    getDeveloperModeSnapshot,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const update = useCallback(
    async (patch: DesktopDeveloperModePatch): Promise<boolean> => {
      if (savingRef.current) return false;
      setError(null);
      if (patch.cdpPort !== undefined && !isValidCdpPort(patch.cdpPort)) {
        setError("invalid_port");
        return false;
      }
      if (hasDesktopHost()) {
        const bridge = desktopDeveloperMode();
        if (!bridge) {
          setError("save_failed");
          return false;
        }
        savingRef.current = true;
        setSaving(true);
        const reqRev = stateRevision;
        try {
          const next = await invokeBridge(() => bridge.update(patch));
          const normalized = normalizeDesktopDeveloperModeState(next);
          if (normalized.loadStatus !== "ready") {
            if (mountedRef.current) setError("save_failed");
            return false;
          }
          if (stateRevision === reqRev) {
            publishState(normalized);
          }
          return true;
        } catch {
          if (mountedRef.current) setError("save_failed");
          return false;
        } finally {
          savingRef.current = false;
          if (mountedRef.current) setSaving(false);
        }
      }
      if (patch.enabled !== undefined) {
        writeWebDeveloperModeEnabled(patch.enabled);
        publishState(makeWebFallbackState(patch.enabled));
      }
      return true;
    },
    [],
  );

  const openDevTools =
    useCallback(async (): Promise<DesktopOpenDevToolsResult> => {
      const bridge = desktopDeveloperMode();
      if (!bridge) {
        return { ok: false, reason: "unsupported" };
      }
      try {
        return await invokeBridge(() => bridge.openDevTools());
      } catch {
        return { ok: false, reason: "window_unavailable" };
      }
    }, []);

  const retryLoad = useCallback(() => {
    setError(null);
    retryDeveloperModeLoad();
  }, []);

  return {
    state,
    saving,
    error,
    setEnabled: (enabled: boolean) => update({ enabled }),
    setCdpEnabled: (cdpEnabled: boolean) => update({ cdpEnabled }),
    setCdpPort: (cdpPort: number) => update({ cdpPort }),
    openDevTools,
    retryLoad,
  };
}
