import { useEffect, useRef, useState } from "react";

import { useDesktopLocalWorkspaceState } from "@/app/desktop-shell";
import type { Message } from "@/i18n/messages";

import type {
  DesktopComputerActionKey,
  DesktopComputerActionLocks,
  DesktopComputerHookState,
  DesktopComputerStatus,
} from "./desktop-computer-actions";
import { desktopComputerMessages } from "./desktop-computer.messages";

// The part of the desktop shell API (`window.lingerDesktop`, exposed by the
// Electron preload) that the Agent creation flow uses. In a browser it is
// absent and the CLI setup instructions are shown instead.
export type { DesktopComputerStatus };

interface DesktopComputerApi {
  getStatus(): Promise<DesktopComputerStatus>;
  onStatus(callback: (status: DesktopComputerStatus) => void): () => void;
  enroll(): Promise<{ computerId: string }>;
  recheckRuntimeHealth?: () => Promise<{
    queued: boolean;
    outboundMessages: boolean;
  }>;
}

const readDesktopHost = () =>
  typeof window === "undefined"
    ? undefined
    : (
        window as {
          lingerDesktop?: {
            computer?: DesktopComputerApi;
            permissions?: DesktopPermissions;
          };
        }
      ).lingerDesktop;

export const desktopComputerApi = (): DesktopComputerApi | undefined =>
  readDesktopHost()?.computer;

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

const loadActions = () => import("./desktop-computer-actions");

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

const INITIAL_STATE: DesktopComputerHookState = {
  status: undefined,
  settled: false,
  connecting: false,
  refreshing: false,
  error: null,
};

// The computer this desktop app runs on, or undefined in a browser.
export function useDesktopComputer(): DesktopComputer | undefined {
  const override =
    import.meta.env.MODE === "test" ? desktopComputerOverrideForTest : null;
  const [api] = useState(override ? undefined : desktopComputerApi);
  const [state, setState] = useState<DesktopComputerHookState>(INITIAL_STATE);
  const refs = useRef<DesktopComputerActionLocks>({ m: true, rev: 0 });

  useEffect(() => {
    if (!api) return;
    let active = true;
    let cleanup: (() => void) | undefined;
    const locks: DesktopComputerActionLocks = { m: true, rev: 0 };
    refs.current = locks;
    void loadActions()
      .then((mod) => {
        if (active) cleanup = mod.mount(api, setState, locks);
      })
      .catch(() => {
        if (active) setState((cur) => ({ ...cur, settled: true }));
      });
    return () => {
      active = false;
      locks.m = false;
      cleanup?.();
    };
  }, [api]);

  if (override) {
    return override();
  }
  if (!api) {
    return undefined;
  }

  const dispatch = async (key: DesktopComputerActionKey) => {
    const fn = api[key];
    const locks = refs.current;
    const isRecheck = key === "recheckRuntimeHealth";
    if (typeof fn !== "function" || locks[key]) {
      return isRecheck ? false : undefined;
    }
    locks[key] = true;
    const startRev = locks.rev;
    let outcome: Promise<unknown>;
    try {
      outcome = Promise.resolve((fn as () => unknown).call(api));
    } catch (error: unknown) {
      outcome = Promise.reject(error);
    }
    outcome.catch(() => undefined);
    try {
      const mod = await loadActions();
      return await mod.run(
        api,
        key,
        outcome,
        locks,
        setState,
        desktopComputerMessages,
        startRev,
      );
    } catch {
      locks[key] = false;
      if (locks.m) {
        setState((cur) => ({
          ...cur,
          connecting: key === "enroll" ? false : cur.connecting,
          refreshing: key === "getStatus" ? false : cur.refreshing,
          error:
            key === "enroll"
              ? desktopComputerMessages.couldNotConnect
              : desktopComputerMessages.couldNotCheck,
        }));
      }
      return isRecheck ? false : undefined;
    }
  };

  return {
    ...state,
    connect: () => {
      void dispatch("enroll");
    },
    refreshStatus: () =>
      dispatch("getStatus") as Promise<DesktopComputerStatus | undefined>,
    recheckRuntimeHealth: () =>
      dispatch("recheckRuntimeHealth") as Promise<boolean>,
  };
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
  return readDesktopHost()?.permissions;
}
