import { useCallback, useState, useSyncExternalStore } from "react";

import {
  desktopDeveloperMode,
  type DesktopCdpRuntimeStatus,
  type DesktopDeveloperModeBridge,
  type DesktopDeveloperModePatch,
  type DesktopDeveloperModeState,
  type DesktopOpenDevToolsResult,
} from "@/app/desktop-shell";

export const DEFAULT_CDP_PORT = 9222;
export const MIN_CDP_PORT = 1024;
export const MAX_CDP_PORT = 65534;
export const DEVELOPER_MODE_STORAGE_KEY = "linger.developerMode.v1";
export const CLIENT_ID_STORAGE_KEY = "linger.clientId.v1";

export type DeveloperModeLoadStatus = "loading" | "ready" | "error";

export interface DeveloperModeState extends DesktopDeveloperModeState {
  readonly isDesktop: boolean;
  readonly loadStatus: DeveloperModeLoadStatus;
}

const INACTIVE_CDP_RUNTIME: DesktopCdpRuntimeStatus = {
  active: false,
  host: "127.0.0.1",
  source: "disabled",
  bindState: "inactive",
};

export function isValidCdpPort(value: number): boolean {
  return (
    Number.isInteger(value) && value >= MIN_CDP_PORT && value <= MAX_CDP_PORT
  );
}

export function formatCdpAddress(port: number): string {
  return `127.0.0.1:${port}`;
}

function hasDesktopHost(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean((window as { lingerDesktop?: unknown }).lingerDesktop);
}

function generateLocalUuid(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let cachedWebClientId: string | undefined;

function browserStorage(): Storage | undefined {
  if (typeof window !== "undefined") {
    try {
      return window.localStorage;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Returns a stable browser-local UUID for pure Web sessions. Never uploaded by
 * default; Desktop sessions use `config.installId` via IPC and never write
 * `linger.clientId.v1` to localStorage.
 */
export function getOrCreateWebClientId(): string {
  if (cachedWebClientId) return cachedWebClientId;
  try {
    const storage = browserStorage();
    const existing = storage?.getItem(CLIENT_ID_STORAGE_KEY)?.trim();
    if (existing && existing.length >= 8 && existing.length <= 128) {
      cachedWebClientId = existing;
      return existing;
    }
    const created = generateLocalUuid();
    storage?.setItem(CLIENT_ID_STORAGE_KEY, created);
    cachedWebClientId = created;
    return created;
  } catch {
    const ephemeral = generateLocalUuid();
    cachedWebClientId = ephemeral;
    return ephemeral;
  }
}

function readWebDeveloperModeEnabled(): boolean {
  try {
    const raw = browserStorage()?.getItem(DEVELOPER_MODE_STORAGE_KEY);
    if (!raw) return false;
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as { enabled?: unknown }).enabled === true
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function writeWebDeveloperModeEnabled(enabled: boolean): void {
  try {
    browserStorage()?.setItem(
      DEVELOPER_MODE_STORAGE_KEY,
      JSON.stringify({ version: 1, enabled }),
    );
  } catch {
    // Private browsing or quota errors degrade to in-memory state.
  }
}

function normalizeDesktopDeveloperModeState(
  next: DesktopDeveloperModeState,
): DeveloperModeState {
  const cdpPort = isValidCdpPort(next.cdpPort)
    ? next.cdpPort
    : DEFAULT_CDP_PORT;
  return {
    ...next,
    cdpPort,
    savedCdpAddress: next.savedCdpAddress || formatCdpAddress(cdpPort),
    isDesktop: true,
    loadStatus: "ready",
  };
}

function makeDesktopPendingState(
  loadStatus: "loading" | "error",
): DeveloperModeState {
  return {
    enabled: false,
    cdpEnabled: false,
    cdpPort: DEFAULT_CDP_PORT,
    savedCdpAddress: formatCdpAddress(DEFAULT_CDP_PORT),
    clientId: "",
    cdpRuntime: INACTIVE_CDP_RUNTIME,
    restartRequired: false,
    devToolsAvailable: false,
    isDesktop: true,
    loadStatus,
  };
}

function makeWebFallbackState(
  enabled = readWebDeveloperModeEnabled(),
): DeveloperModeState {
  return {
    enabled,
    cdpEnabled: false,
    cdpPort: DEFAULT_CDP_PORT,
    savedCdpAddress: formatCdpAddress(DEFAULT_CDP_PORT),
    clientId: getOrCreateWebClientId(),
    cdpRuntime: INACTIVE_CDP_RUNTIME,
    restartRequired: false,
    devToolsAvailable: false,
    isDesktop: false,
    loadStatus: "ready",
  };
}

// Single module-level external store so all subscribers share one subscription,
// never write Web UUIDs on Desktop, and ignore stale async getState responses.
let currentState: DeveloperModeState | undefined;
let stateRevision = 0;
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

function fetchDesktopState(bridge: DesktopDeveloperModeBridge): void {
  const requestRevision = stateRevision;
  void bridge
    .getState()
    .then((next) => {
      // Ignore stale initial fetch if a newer update() or onState push landed.
      if (stateRevision !== requestRevision) return;
      if (activeBridge !== bridge) return;
      publishState(normalizeDesktopDeveloperModeState(next));
    })
    .catch(() => {
      if (stateRevision !== requestRevision) return;
      if (activeBridge !== bridge) return;
      publishState(makeDesktopPendingState("error"));
    });
}

function onWindowStorage(event: StorageEvent): void {
  if (hasDesktopHost()) return;
  if (
    event.key === DEVELOPER_MODE_STORAGE_KEY ||
    event.key === CLIENT_ID_STORAGE_KEY ||
    event.key === null
  ) {
    if (event.key === CLIENT_ID_STORAGE_KEY || event.key === null) {
      cachedWebClientId = undefined;
    }
    publishState(makeWebFallbackState());
  }
}

function ensureExternalSubscriptions(): void {
  const desktopHost = hasDesktopHost();
  if (desktopHost) {
    const bridge = desktopDeveloperMode();
    if (!bridge) {
      if (currentState?.loadStatus !== "error" || !currentState.isDesktop) {
        publishState(makeDesktopPendingState("error"));
      }
      return;
    }
    if (activeBridge !== bridge) {
      desktopUnsubscribe?.();
      activeBridge = bridge;
      desktopUnsubscribe = bridge.onState((next) => {
        if (activeBridge !== bridge) return;
        publishState(normalizeDesktopDeveloperModeState(next));
      });
      fetchDesktopState(bridge);
    }
  } else {
    if (desktopUnsubscribe) {
      desktopUnsubscribe();
      desktopUnsubscribe = undefined;
      activeBridge = undefined;
    }
    if (!storageListenerAttached && typeof window !== "undefined") {
      storageListenerAttached = true;
      window.addEventListener("storage", onWindowStorage);
    }
  }
}

function teardownExternalSubscriptions(): void {
  desktopUnsubscribe?.();
  desktopUnsubscribe = undefined;
  activeBridge = undefined;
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
    desktopUnsubscribe?.();
    activeBridge = bridge;
    desktopUnsubscribe = bridge.onState((next) => {
      if (activeBridge !== bridge) return;
      publishState(normalizeDesktopDeveloperModeState(next));
    });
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
    options.state.cdpRuntime.active ||
    options.state.loadStatus === "error"
  );
}

/** Resets cached module state for deterministic unit tests. */
export function resetDeveloperModeStoreForTest(): void {
  teardownExternalSubscriptions();
  cachedWebClientId = undefined;
  currentState = undefined;
  initializedForDesktop = undefined;
  stateRevision = 0;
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

  const update = useCallback(
    async (patch: DesktopDeveloperModePatch): Promise<boolean> => {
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
        setSaving(true);
        try {
          const next = await bridge.update(patch);
          publishState(normalizeDesktopDeveloperModeState(next));
          return true;
        } catch {
          setError("save_failed");
          return false;
        } finally {
          setSaving(false);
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
        return await bridge.openDevTools();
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
