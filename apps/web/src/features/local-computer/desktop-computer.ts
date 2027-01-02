import { useCallback, useEffect, useRef, useState } from "react";

import { useDesktopLocalWorkspaceState } from "@/app/desktop-shell";
import type { Message } from "@/i18n/messages";

import { desktopComputerMessages } from "./desktop-computer.messages";

// The part of the desktop shell API (`window.lingerDesktop`, exposed by the
// Electron preload) that the Agent creation flow uses. In a browser it is
// absent and the CLI setup instructions are shown instead.
export interface DesktopComputerStatus {
  readonly bridge: string;
  readonly runtime: string;
  readonly computerId?: string;
  readonly activeOperations: number;
}

interface DesktopComputerApi {
  getStatus(): Promise<DesktopComputerStatus>;
  onStatus(callback: (status: DesktopComputerStatus) => void): () => void;
  enroll(): Promise<{ computerId: string }>;
  recheckRuntimeHealth?: () => Promise<{
    queued: boolean;
    outboundMessages: boolean;
  }>;
}

export const desktopComputerApi = (): DesktopComputerApi | undefined =>
  typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { computer?: DesktopComputerApi } })
        .lingerDesktop?.computer;

/**
 * Whether the active server ships a downloadable CLI Computer release.
 * The desktop app's own local server runs with its built-in Computer and
 * serves no `/install/` release, so CLI install entry points stay hidden while
 * the window shows it (and while that check is in flight so buttons never
 * flash). Browsers and desktop windows pointed at a remote server return true.
 */
export function useCliInstallAvailable(): boolean {
  return useDesktopLocalWorkspaceState() === "remote";
}

export interface DesktopComputer {
  readonly status: DesktopComputerStatus | undefined;
  /** The first status read has finished, whether or not it succeeded. */
  readonly settled: boolean;
  readonly connecting: boolean;
  readonly refreshing: boolean;
  readonly error: Message<string> | null;
  connect(): void;
  refreshStatus(): Promise<DesktopComputerStatus | undefined>;
  recheckRuntimeHealth(): Promise<boolean>;
}

const DESKTOP_COMPUTER_ERROR_CODES: Record<string, Message<string>> = {
  COMPUTER_CONNECT_FAILED: desktopComputerMessages.couldNotConnect,
  COMPUTER_STATUS_CHECK_FAILED: desktopComputerMessages.couldNotCheck,
};

function readDesktopComputerErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || Array.isArray(error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.trim() ? code.trim() : undefined;
}

/**
 * Maps an Electron IPC error from `window.lingerDesktop.computer` to a
 * localized message via a strict structured error-code allowlist so raw
 * `error.message` strings (host paths, loopback URLs, Bearer tokens, or
 * Electron IPC prefixes) never reach UI alerts.
 */
export function resolveDesktopComputerError(
  error: unknown,
  fallback: "connect" | "check",
): Message<string> {
  const code = readDesktopComputerErrorCode(error);
  if (code && Object.hasOwn(DESKTOP_COMPUTER_ERROR_CODES, code)) {
    return DESKTOP_COMPUTER_ERROR_CODES[code]!;
  }
  return fallback === "connect"
    ? desktopComputerMessages.couldNotConnect
    : desktopComputerMessages.couldNotCheck;
}

let desktopComputerOverrideForTest: (() => DesktopComputer | undefined) | null =
  null;

export function setDesktopComputerOverrideForTest(
  override: (() => DesktopComputer | undefined) | null,
) {
  desktopComputerOverrideForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    desktopComputerOverrideForTest = null;
  });
}

// The computer this desktop app runs on, or undefined in a browser.
export function useDesktopComputer(): DesktopComputer | undefined {
  const override =
    import.meta.env.MODE === "test" ? desktopComputerOverrideForTest : null;
  const [api] = useState(() => (override ? undefined : desktopComputerApi()));
  const [status, setStatus] = useState<DesktopComputerStatus>();
  const [settled, setSettled] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<Message<string> | null>(null);
  const mountedRef = useRef(true);
  const connectingRef = useRef(false);
  const refreshingRef = useRef(false);
  const recheckingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      connectingRef.current = false;
      refreshingRef.current = false;
      recheckingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!api) return;
    let active = true;
    // A status read that never answers must not hold the page back for long.
    const settleTimer = setTimeout(() => {
      if (active) setSettled(true);
    }, 2_000);
    if (typeof api.getStatus === "function") {
      try {
        void Promise.resolve(api.getStatus())
          .then((next) => {
            if (active && next && typeof next === "object") setStatus(next);
          })
          .catch(() => undefined)
          .finally(() => {
            clearTimeout(settleTimer);
            if (active) setSettled(true);
          });
      } catch {
        clearTimeout(settleTimer);
        if (active) setSettled(true);
      }
    } else {
      clearTimeout(settleTimer);
      setSettled(true);
    }

    let off: unknown;
    if (typeof api.onStatus === "function") {
      try {
        off = api.onStatus((next) => {
          if (active && next && typeof next === "object") setStatus(next);
        });
      } catch {
        // Degrade cleanly if preload onStatus throws synchronously.
      }
    }
    return () => {
      active = false;
      clearTimeout(settleTimer);
      if (typeof off === "function") {
        try {
          (off as () => void)();
        } catch {
          // Ignore preload unsubscribe errors on unmount.
        }
      }
    };
  }, [api]);

  const refreshStatus = useCallback(async () => {
    if (!api || typeof api.getStatus !== "function" || refreshingRef.current) {
      return undefined;
    }
    refreshingRef.current = true;
    setRefreshing(true);
    setError(null);
    try {
      const next = await Promise.resolve(api.getStatus());
      if (mountedRef.current && next && typeof next === "object") {
        setStatus(next);
      }
      return next;
    } catch (reason: unknown) {
      if (mountedRef.current) {
        setError(resolveDesktopComputerError(reason, "check"));
      }
      return undefined;
    } finally {
      refreshingRef.current = false;
      if (mountedRef.current) setRefreshing(false);
    }
  }, [api]);

  const connect = useCallback(() => {
    if (!api || typeof api.enroll !== "function" || connectingRef.current) {
      return;
    }
    connectingRef.current = true;
    setConnecting(true);
    setError(null);
    let pending: Promise<{ computerId: string }>;
    try {
      pending = Promise.resolve(api.enroll());
    } catch (reason: unknown) {
      connectingRef.current = false;
      if (mountedRef.current) {
        setError(resolveDesktopComputerError(reason, "connect"));
        setConnecting(false);
      }
      return;
    }
    void pending
      .then(async (enrolled) => {
        const computerId = enrolled?.computerId;
        if (mountedRef.current && computerId) {
          setStatus((current) =>
            current ? { ...current, computerId } : current,
          );
        }
        if (typeof api.getStatus === "function") {
          try {
            const next = await Promise.resolve(api.getStatus());
            if (mountedRef.current && next && typeof next === "object") {
              setStatus({
                ...next,
                ...(computerId
                  ? { computerId: next.computerId ?? computerId }
                  : {}),
              });
            }
          } catch {
            // Keep the enrolled computerId even if an immediate status read fails.
          }
        }
      })
      .catch((reason: unknown) => {
        if (mountedRef.current) {
          setError(resolveDesktopComputerError(reason, "connect"));
        }
      })
      .finally(() => {
        connectingRef.current = false;
        if (mountedRef.current) setConnecting(false);
      });
  }, [api]);

  const recheckRuntimeHealth = useCallback(async () => {
    if (
      !api ||
      typeof api.recheckRuntimeHealth !== "function" ||
      recheckingRef.current
    ) {
      return false;
    }
    recheckingRef.current = true;
    try {
      const result = await Promise.resolve(api.recheckRuntimeHealth());
      return result?.queued === true;
    } catch (reason: unknown) {
      if (mountedRef.current) {
        setError(resolveDesktopComputerError(reason, "check"));
      }
      return false;
    } finally {
      recheckingRef.current = false;
    }
  }, [api]);

  if (override) {
    return override();
  }

  return api
    ? {
        status,
        settled,
        connecting,
        refreshing,
        error,
        connect,
        refreshStatus,
        recheckRuntimeHealth,
      }
    : undefined;
}

export type DesktopPermissionId =
  | "screen_recording"
  | "accessibility"
  | "microphone";

export type DesktopExtendedPermissionId =
  | DesktopPermissionId
  | "automation"
  | "folders"
  | "full_disk"
  | "app_management";

export type DesktopPromptablePermissionId =
  | DesktopPermissionId
  | "automation"
  | "folders";

export type DesktopPermissionStateValue =
  | "granted"
  | "denied"
  | "not_determined"
  | "unknown";

export type DesktopSigningMode =
  | "developer-id"
  | "self-signed"
  | "adhoc"
  | "unknown";

export interface DesktopSigningInfo {
  readonly mode: DesktopSigningMode;
  readonly stableIdentity: boolean;
  readonly authority?: string;
  readonly teamIdentifier?: string;
}

export interface DesktopPermissionOverviewEntry {
  readonly id: DesktopExtendedPermissionId;
  readonly state: DesktopPermissionStateValue;
  readonly prompt: "available" | "settings_only";
  readonly relaunch_required: boolean;
}

export interface DesktopPermissionOverview {
  readonly signing: DesktopSigningInfo;
  readonly permissions: readonly DesktopPermissionOverviewEntry[];
}

// A permission step the desktop app takes on its own Mac without TeamHub.
// It runs Linger's own steps and opens any System Settings pane; CuaDriver's
// prompt and restart need the daemon.
export type DesktopPermissionStep =
  | {
      readonly action: "prompt";
      readonly subject: "linger";
      readonly permission: DesktopPromptablePermissionId;
    }
  | {
      readonly action: "open_settings";
      readonly subject: "linger" | "computer_use";
      readonly permission: DesktopExtendedPermissionId;
    }
  | { readonly action: "relaunch"; readonly subject: "linger" };

export interface DesktopPermissions {
  act(step: DesktopPermissionStep): Promise<void>;
  getOverview?(): Promise<DesktopPermissionOverview>;
}

// The desktop app's permission steps, or undefined in a browser or off macOS.
export function desktopPermissions(): DesktopPermissions | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { permissions?: DesktopPermissions } })
        .lingerDesktop?.permissions;
}
