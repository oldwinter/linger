import { useCallback, useEffect, useState } from "react";

import {
  desktopDeveloperMode,
  type DesktopCdpRuntimeStatus,
  type DesktopDeveloperModePatch,
  type DesktopDeveloperModeState,
  type DesktopOpenDevToolsResult,
} from "@/app/desktop-shell";

export const DEFAULT_CDP_PORT = 9222;
export const MIN_CDP_PORT = 1024;
export const MAX_CDP_PORT = 65535;
export const DEVELOPER_MODE_STORAGE_KEY = "linger.developerMode.v1";
export const CLIENT_ID_STORAGE_KEY = "linger.clientId.v1";

export interface DeveloperModeState extends DesktopDeveloperModeState {
  readonly isDesktop: boolean;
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
 * default; Desktop sessions use `config.installId` via IPC instead.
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
  };
}

let currentState: DeveloperModeState = makeWebFallbackState();
let desktopSubscribed = false;
let desktopUnsubscribe: (() => void) | undefined;
const listeners = new Set<(state: DeveloperModeState) => void>();

function publishState(next: DeveloperModeState): void {
  currentState = next;
  for (const listener of listeners) {
    listener(next);
  }
}

export function getDeveloperModeSnapshot(): DeveloperModeState {
  return currentState;
}

/**
 * Safety rule for Simple Mode visibility: hide Developer Mode in Simple Mode
 * when completely inactive, but force visibility whenever Developer Mode or
 * Local Automation (CDP) is enabled or currently listening so an active debug
 * surface or port can never become hidden.
 */
export function shouldShowDeveloperModeSection(options: {
  readonly isSimpleMode: boolean;
  readonly state: Pick<
    DeveloperModeState,
    "enabled" | "cdpEnabled" | "cdpRuntime"
  >;
}): boolean {
  if (!options.isSimpleMode) return true;
  return (
    options.state.enabled ||
    options.state.cdpEnabled ||
    options.state.cdpRuntime.active
  );
}

/** Resets cached module state for deterministic unit tests. */
export function resetDeveloperModeStoreForTest(): void {
  desktopUnsubscribe?.();
  desktopUnsubscribe = undefined;
  desktopSubscribed = false;
  cachedWebClientId = undefined;
  listeners.clear();
  currentState = makeWebFallbackState();
}

export function useDeveloperModeStore() {
  const [state, setState] = useState<DeveloperModeState>(() => {
    const bridge = desktopDeveloperMode();
    if (!bridge) {
      const fresh = makeWebFallbackState();
      currentState = fresh;
      return fresh;
    }
    return currentState;
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listeners.add(setState);
    const bridge = desktopDeveloperMode();
    let cancelled = false;

    if (bridge) {
      if (!desktopSubscribed) {
        desktopSubscribed = true;
        desktopUnsubscribe = bridge.onState((next) => {
          publishState(normalizeDesktopDeveloperModeState(next));
        });
      }
      void bridge
        .getState()
        .then((next) => {
          if (cancelled) return;
          publishState(normalizeDesktopDeveloperModeState(next));
        })
        .catch(() => {
          // Keep current state if bridge temporarily unavailable.
        });
    } else {
      publishState(makeWebFallbackState());
    }

    const onStorage = (event: StorageEvent) => {
      if (desktopDeveloperMode()) return;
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
    };
    window.addEventListener("storage", onStorage);

    return () => {
      cancelled = true;
      listeners.delete(setState);
      window.removeEventListener("storage", onStorage);
      if (listeners.size === 0 && desktopSubscribed) {
        desktopUnsubscribe?.();
        desktopUnsubscribe = undefined;
        desktopSubscribed = false;
      }
    };
  }, []);

  const update = useCallback(
    async (patch: DesktopDeveloperModePatch): Promise<boolean> => {
      setError(null);
      if (patch.cdpPort !== undefined && !isValidCdpPort(patch.cdpPort)) {
        setError("invalid_port");
        return false;
      }
      const bridge = desktopDeveloperMode();
      if (!bridge) {
        if (patch.enabled !== undefined) {
          writeWebDeveloperModeEnabled(patch.enabled);
          publishState(makeWebFallbackState(patch.enabled));
        }
        return true;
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

  return {
    state,
    saving,
    error,
    setEnabled: (enabled: boolean) => update({ enabled }),
    setCdpEnabled: (cdpEnabled: boolean) => update({ cdpEnabled }),
    setCdpPort: (cdpPort: number) => update({ cdpPort }),
    openDevTools,
  };
}
