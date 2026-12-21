// Shared IPC contract and types for LingerX Smart Power Awake Guard
// (on-demand sleep prevention while assistants or local models are active).

export const POWER_AWAKE_MODES = [
  "prevent-app-suspension",
  "prevent-display-sleep",
  "off",
] as const;

export type PowerAwakeMode = (typeof POWER_AWAKE_MODES)[number];
export type PowerAwakeActiveBlockerMode = Exclude<PowerAwakeMode, "off">;

export const DEFAULT_POWER_AWAKE_MODE: PowerAwakeMode =
  "prevent-app-suspension";
export const DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY = true;
export const POWER_AWAKE_LOW_BATTERY_THRESHOLD_PERCENT = 20;

export const POWER_AWAKE_IPC = {
  powerAwakeGetState: "power-awake.get-state",
  powerAwakeUpdate: "power-awake.update",
  powerAwakeSetTemporaryPause: "power-awake.set-temporary-pause",
  powerAwakeSyncActiveRuns: "power-awake.sync-active-runs",
  powerAwakeStateEvent: "power-awake.state.event",
  gatewayConsoleNavigate: "gateway-console.navigate.event",
} as const;

export type PowerAwakeEffectiveState =
  | "idle"
  | "off"
  | "blocking"
  | "paused_manual"
  | "paused_low_battery";

export interface PowerAwakeBatterySnapshot {
  readonly supported: boolean;
  readonly onBattery: boolean;
  readonly percent: number | null;
  readonly isLow: boolean;
}

export interface PowerAwakeStateSnapshot {
  readonly mode: PowerAwakeMode;
  readonly pauseOnLowBattery: boolean;
  readonly lowBatteryThresholdPercent: number;
  readonly effectiveState: PowerAwakeEffectiveState;
  readonly blocking: boolean;
  readonly blockingMode: PowerAwakeActiveBlockerMode | null;
  readonly activeRunCount: number;
  readonly temporarilyPaused: boolean;
  readonly battery: PowerAwakeBatterySnapshot;
  readonly debouncingRelease: boolean;
  /**
   * True when the user's explicit "Keep Online" (`preventSleep`) preference is
   * active and independently holding a system sleep blocker.
   */
  readonly keepOnlineActive?: boolean;
}

export interface PowerAwakePreferencesPatch {
  readonly mode?: PowerAwakeMode;
  readonly pauseOnLowBattery?: boolean;
}

export interface GatewayConsoleNavigateTarget {
  readonly tab: "overview" | "models" | "network" | "resources" | "settings";
  readonly focusSection?: "power-awake";
}

export interface GatewayConsolePowerAwakeApi {
  getState(): Promise<PowerAwakeStateSnapshot>;
  update(patch: PowerAwakePreferencesPatch): Promise<PowerAwakeStateSnapshot>;
  setTemporaryPause(paused: boolean): Promise<PowerAwakeStateSnapshot>;
  onState(callback: (state: PowerAwakeStateSnapshot) => void): () => void;
  onNavigate?(
    callback: (target: GatewayConsoleNavigateTarget) => void,
  ): () => void;
}

export interface DesktopPowerAwakeApi extends GatewayConsolePowerAwakeApi {
  syncActiveRuns(runIds: readonly string[]): Promise<PowerAwakeStateSnapshot>;
}
