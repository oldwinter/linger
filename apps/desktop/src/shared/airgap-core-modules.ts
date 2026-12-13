import type { AirgapEnforcementStatus } from "@linger/service-kit/airgap";

export const CORE_MODULE_IDS = [
  "hud-island",
  "quick-capture",
  "terminal-workspace",
  "voice-transcription",
  "computer-automation",
  "routines-proactive",
  "room-deck",
  "personal-knowledge",
  "personal-pulse",
  "work-dashboard",
  "external-connectors",
  "companion-mesh",
] as const;

export type CoreModuleId = (typeof CORE_MODULE_IDS)[number];

const CORE_MODULE_ID_SET: ReadonlySet<string> = new Set(CORE_MODULE_IDS);

export function isCoreModuleId(value: unknown): value is CoreModuleId {
  return typeof value === "string" && CORE_MODULE_ID_SET.has(value);
}

export interface CoreModuleBundleRef {
  readonly bundleId: string;
  readonly requiredForRuntime: boolean;
}

/** Reserved bundle bindings for on-demand desktop capability packs (`item:112`). */
export const CORE_MODULE_BUNDLES: Partial<
  Record<CoreModuleId, CoreModuleBundleRef>
> = {
  "voice-transcription": {
    bundleId: "voice-pack",
    requiredForRuntime: false,
  },
  "computer-automation": {
    bundleId: "computer-use-pack",
    requiredForRuntime: true,
  },
};

export type CoreModuleAvailability =
  | "available"
  | "not_installed"
  | "installing"
  | "unsupported_platform";

export type CoreModuleRuntimeStatus =
  | "running"
  | "standby"
  | "paused_by_airgap"
  | "off"
  | "not_installed"
  | "unsupported_platform";

export type AirgapDeepLinkAction = "status" | "on" | "off" | "toggle";

export interface DesktopAirgapEnforcement {
  readonly desktop: AirgapEnforcementStatus;
  readonly daemon: AirgapEnforcementStatus;
  readonly teamhub: AirgapEnforcementStatus;
  readonly nodeServices: AirgapEnforcementStatus;
}

export interface DesktopAirgapState {
  readonly enabled: boolean;
  readonly updatedAt?: string;
  readonly source?: string;
  readonly blockedCount: number;
  readonly enforcement: DesktopAirgapEnforcement;
  readonly suspendedModules: readonly CoreModuleId[];
}

export interface DesktopCoreModulesState {
  readonly disabledIds: readonly CoreModuleId[];
  readonly statuses: Readonly<Record<CoreModuleId, CoreModuleRuntimeStatus>>;
  readonly availability: Readonly<Record<CoreModuleId, CoreModuleAvailability>>;
  readonly updatedAt?: string;
  readonly syncError?: string;
}

export interface DesktopAirgapApi {
  getState: () => Promise<DesktopAirgapState>;
  setEnabled: (
    enabled: boolean,
    source?: string,
  ) => Promise<DesktopAirgapState>;
  onState: (callback: (state: DesktopAirgapState) => void) => () => void;
}

export interface DesktopCoreModulesApi {
  getState: () => Promise<DesktopCoreModulesState>;
  setEnabled: (
    moduleId: CoreModuleId,
    enabled: boolean,
  ) => Promise<DesktopCoreModulesState>;
  resetDefaults: () => Promise<DesktopCoreModulesState>;
  onState: (callback: (state: DesktopCoreModulesState) => void) => () => void;
}
