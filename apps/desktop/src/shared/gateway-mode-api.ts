export const GATEWAY_MODE_IPC = {
  getState: "gateway-mode.get-state",
  checkBusy: "gateway-mode.check-busy",
  enter: "gateway-mode.enter",
  exit: "gateway-mode.exit",
  upgradeStandaloneToFull: "gateway-mode.upgrade-standalone-to-full",
  changedEvent: "gateway-mode.changed",
  // Gateway Console–exclusive channels (served ONLY to app://shell/gateway.html).
  consoleGetSettings: "gateway-console.get-settings",
  consoleUpdateSettings: "gateway-console.update-settings",
  consoleLanguageChanged: "gateway-console.language-changed",
  consoleNetworkActivity: "gateway-console.network-activity",
  consoleClearNetworkActivity: "gateway-console.network-activity-clear",
  consoleCopyClipboard: "gateway-console.copy-clipboard",
  consoleSaveDiagnostics: "gateway-console.save-diagnostics",
} as const;

export type DesktopAppMode = "full" | "gateway";

export type GatewayInstallKind = "managed" | "standalone";

export type GatewayModePhase =
  | "full"
  | "entering_gateway"
  | "gateway"
  | "exiting_gateway";

export type GatewayModeTransitionStep =
  | "checking"
  | "switching_console"
  | "suspending_modules"
  | "slimming_daemon"
  | "starting_gateway"
  | "stopping_services"
  | "starting_services"
  | "resuming_daemon"
  | "restoring_modules"
  | "restoring_window";

export interface GatewayModeBusyDetails {
  readonly busy: boolean;
  readonly activeOperations: number;
  readonly activeModelInvokes: number;
  readonly voiceActive: boolean;
  readonly updateTransitioning: boolean;
}

/**
 * Counts active blocking items (tasks, model invokes, voice window, update)
 * shown in the Gateway Mode confirmation prompt. Always returns at least 1.
 */
export function countGatewayModeBusyItems(
  details?: GatewayModeBusyDetails,
): number {
  if (!details) return 1;
  return Math.max(
    1,
    details.activeOperations +
      details.activeModelInvokes +
      (details.voiceActive ? 1 : 0) +
      (details.updateTransitioning ? 1 : 0),
  );
}

export interface DesktopGatewayModeState {
  readonly appMode: DesktopAppMode;
  readonly installKind?: GatewayInstallKind;
  readonly phase: GatewayModePhase;
  readonly step?: GatewayModeTransitionStep;
  readonly stoppedServicesCount: number;
  readonly stoppedServices: readonly string[];
  readonly serviceReconcileVerified?: boolean;
  readonly resourceSnapshotSeq?: number;
  readonly estimatedSavedBytes: number;
  readonly memoryBaselineBytes?: number;
  readonly lastError?: string;
  readonly gatewayAutoStartError?: string;
  readonly updatedAt: string;
}

export type DesktopGatewayModeResult =
  | { readonly ok: true; readonly state: DesktopGatewayModeState }
  | {
      readonly ok: false;
      readonly code:
        | "BUSY_TASKS"
        | "TRANSITION_FAILED"
        | "INVALID_REQUEST"
        | "UNAVAILABLE";
      readonly message: string;
      readonly state: DesktopGatewayModeState;
      readonly busyDetails?: GatewayModeBusyDetails;
    };

export interface DesktopGatewayModeEnterOptions {
  readonly force?: boolean;
}

export interface DesktopGatewayModeExitOptions {
  readonly preferredInterfaceMode?: "simple" | "expert";
}

export interface DesktopGatewayModeApi {
  getState(): Promise<DesktopGatewayModeState>;
  checkBusy(): Promise<GatewayModeBusyDetails>;
  enter(
    options?: DesktopGatewayModeEnterOptions,
  ): Promise<DesktopGatewayModeResult>;
  exit(
    options?: DesktopGatewayModeExitOptions,
  ): Promise<DesktopGatewayModeResult>;
  upgradeStandaloneToFull?(): Promise<DesktopGatewayModeResult>;
  onState(callback: (state: DesktopGatewayModeState) => void): () => void;
}

export type GatewayConsoleThemePreference =
  | "system"
  | "light"
  | "dark"
  | "black";

export interface GatewayConsoleSettings {
  readonly theme: GatewayConsoleThemePreference;
  readonly language: "en" | "zh-CN";
  readonly autoStartGateway: boolean;
  readonly idleUnloadTtlSec: number;
  readonly airgapEnabled: boolean;
  readonly airgapBlockedCount: number;
  readonly appVersion: string;
  readonly platform: string;
}

export interface GatewayConsoleSettingsPatch {
  readonly theme?: GatewayConsoleThemePreference;
  readonly language?: "en" | "zh-CN";
  readonly autoStartGateway?: boolean;
  readonly idleUnloadTtlSec?: number;
}

export interface GatewayConsoleNetworkEvent {
  readonly id: string;
  readonly at: number;
  readonly source: string;
  readonly kind: string;
  readonly target: string;
  readonly boundary: string;
  readonly sent: number;
  readonly received: number;
  readonly state: string;
  readonly reason?: string;
}
