import type { PrimaryNavItemId as CoreModuleNavItemId } from "@/features/rooms/primary-navigation/primary-nav-registry";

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

export type CoreModuleCategory =
  | "desktop"
  | "workspace"
  | "automation"
  | "connectivity";

export type CoreModulePlatform = "web" | "desktop" | "macos";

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

export interface CoreModuleBundleRef {
  readonly bundleId: string;
  readonly requiredForRuntime: boolean;
}

export interface CoreModuleDefinition {
  readonly id: CoreModuleId;
  readonly category: CoreModuleCategory;
  readonly platforms: readonly CoreModulePlatform[];
  /** Optional desktop capability pack binding reserved for `item:112`. */
  readonly bundle?: CoreModuleBundleRef;
  readonly navItemIds?: readonly CoreModuleNavItemId[];
  readonly jumpPlaceIds?: readonly string[];
  readonly routeSuffix?: string;
  readonly routePrefixes?: readonly string[];
  readonly pausedByAirgap?: boolean;
}

const CORE_MODULE_ID_SET: ReadonlySet<string> = new Set(CORE_MODULE_IDS);

const NAV_ITEM_TO_MODULE: Partial<Record<CoreModuleNavItemId, CoreModuleId>> = {
  routines: "routines-proactive",
  wiki: "personal-knowledge",
  pulse: "personal-pulse",
  dashboard: "work-dashboard",
  connectors: "external-connectors",
};

export const AIRGAP_PAUSED_CORE_MODULES: ReadonlySet<CoreModuleId> = new Set([
  "companion-mesh",
  "external-connectors",
]);

export function isCoreModuleId(value: unknown): value is CoreModuleId {
  return typeof value === "string" && CORE_MODULE_ID_SET.has(value);
}

export function isNavItemDisabledByCoreModules(
  navId: CoreModuleNavItemId,
  disabledIds: ReadonlySet<CoreModuleId>,
): boolean {
  const mod = NAV_ITEM_TO_MODULE[navId];
  return mod !== undefined && disabledIds.has(mod);
}
