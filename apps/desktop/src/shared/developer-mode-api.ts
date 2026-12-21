// IPC contract for LingerX Developer Mode, Local Automation (CDP),
// Client ID, and native DevTools opening.

export const DEFAULT_DEVELOPER_CDP_PORT = 9222;
export const MIN_DEVELOPER_CDP_PORT = 1024;
export const MAX_DEVELOPER_CDP_PORT = 65534;
export const DEVELOPER_CDP_HOST = "127.0.0.1" as const;

export const DEVELOPER_MODE_IPC = {
  developerModeGetState: "developer-mode.get-state",
  developerModeUpdate: "developer-mode.update",
  developerModeStateEvent: "developer-mode.state.event",
  developerModeOpenDevTools: "developer-mode.open-devtools",
} as const;

export type DesktopCdpRuntimeSource = "cli" | "config" | "disabled";

export type DesktopCdpBindState =
  | "inactive"
  | "pending"
  | "listening"
  | "port_in_use"
  | "not_listening"
  | "probe_failed";

export type DesktopCdpCliOverrideExitHint =
  | "restart_clears_cli"
  | "relaunch_without_cli";

export interface DesktopCdpRuntimeStatus {
  readonly active: boolean;
  readonly host: typeof DEVELOPER_CDP_HOST;
  readonly port?: number;
  readonly address?: string;
  readonly source: DesktopCdpRuntimeSource;
  readonly bindState: DesktopCdpBindState;
  readonly cliPort?: number;
  readonly cliOverrideExitHint?: DesktopCdpCliOverrideExitHint;
}

export interface DesktopDeveloperModeState {
  readonly enabled: boolean;
  readonly cdpEnabled: boolean;
  readonly cdpPort: number;
  readonly savedCdpAddress: string;
  readonly clientId: string;
  readonly cdpRuntime: DesktopCdpRuntimeStatus;
  readonly restartRequired: boolean;
  readonly devToolsAvailable: boolean;
}

export interface DesktopDeveloperModePatch {
  readonly enabled?: boolean;
  readonly cdpEnabled?: boolean;
  readonly cdpPort?: number;
}

export type DesktopOpenDevToolsResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "window_unavailable" | "unsupported";
    };

export interface DesktopDeveloperModeApi {
  getState(): Promise<DesktopDeveloperModeState>;
  update(patch: DesktopDeveloperModePatch): Promise<DesktopDeveloperModeState>;
  onState(callback: (state: DesktopDeveloperModeState) => void): () => void;
  openDevTools(): Promise<DesktopOpenDevToolsResult>;
}
