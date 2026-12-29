import { useCallback, useEffect, useState } from "react";

import { useDesktopLocalWorkspaceState } from "@/app/desktop-shell";
import { translate } from "@/i18n/language";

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
  readonly error: string | undefined;
  connect(): void;
  refreshStatus(): Promise<DesktopComputerStatus | undefined>;
  recheckRuntimeHealth(): Promise<boolean>;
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
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!api) return;
    let active = true;
    // A status read that never answers must not hold the page back for long.
    const settleTimer = setTimeout(() => setSettled(true), 2_000);
    void api
      .getStatus()
      .then((next) => {
        if (active) setStatus(next);
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(settleTimer);
        if (active) setSettled(true);
      });
    const off = api.onStatus((next) => setStatus(next));
    return () => {
      active = false;
      clearTimeout(settleTimer);
      off();
    };
  }, [api]);

  const refreshStatus = useCallback(async () => {
    if (!api) return undefined;
    setRefreshing(true);
    setError(undefined);
    try {
      const next = await api.getStatus();
      setStatus(next);
      return next;
    } catch (reason: unknown) {
      setError(
        reason instanceof Error
          ? reason.message
          : translate(desktopComputerMessages.couldNotCheck),
      );
      return undefined;
    } finally {
      setRefreshing(false);
    }
  }, [api]);

  const connect = useCallback(() => {
    if (!api) return;
    setConnecting(true);
    setError(undefined);
    api
      .enroll()
      .then(async ({ computerId }) => {
        setStatus((current) =>
          current ? { ...current, computerId } : current,
        );
        try {
          const next = await api.getStatus();
          setStatus({ ...next, computerId: next.computerId ?? computerId });
        } catch {
          // Keep the enrolled computerId even if an immediate status read fails.
        }
      })
      .catch((reason: unknown) =>
        setError(
          reason instanceof Error
            ? reason.message
            : translate(desktopComputerMessages.couldNotConnect),
        ),
      )
      .finally(() => setConnecting(false));
  }, [api]);

  const recheckRuntimeHealth = useCallback(async () => {
    if (!api?.recheckRuntimeHealth) return false;
    try {
      const result = await api.recheckRuntimeHealth();
      return result.queued === true;
    } catch (reason: unknown) {
      setError(
        reason instanceof Error
          ? reason.message
          : translate(desktopComputerMessages.couldNotCheck),
      );
      return false;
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
