import type { PrimaryNavItemId } from "../primary-navigation/primary-nav-registry";
import type { PanelTab, PanelTabKind } from "../task-sidebar/panel-tab-types";
import type { InterfaceMode } from "./discovery";

export type LayoutKind = "everyday" | "engineering";

/**
 * Everyday Mode primary rail: 4 calm top-level destinations.
 * Messages, Action Center (Live Center), Library, and Automations.
 */
export const EVERYDAY_PRIMARY_NAV_IDS = [
  "messages",
  "action-center",
  "library",
  "routines",
] as const satisfies readonly PrimaryNavItemId[];

/**
 * Everyday Mode overflow ("More") destinations.
 * Developer connectors remain Engineering-only.
 */
export const EVERYDAY_MORE_NAV_IDS = [
  "wiki",
  "pulse",
  "briefing",
  "dashboard",
  "studio",
] as const satisfies readonly PrimaryNavItemId[];

export const ENGINEERING_ONLY_NAV_IDS = [
  "connectors",
] as const satisfies readonly PrimaryNavItemId[];

/**
 * Right-panel tabs restricted to Engineering Mode:
 * - `terminals` (Herdr Terminal workspace)
 * - `collaboration` (multi-agent team.md / review workbench)
 */
export const ENGINEERING_ONLY_PANEL_TAB_KINDS = [
  "terminals",
  "collaboration",
] as const satisfies readonly PanelTabKind[];

/**
 * Right-panel tabs allowed in Everyday Mode:
 * Documents/Artifacts (`file`), Tasks (`agentTasks`, `taskActivity`),
 * Automations (`routines`), Assistant/Room Info (`agentInfo`, `roomInfo`,
 * `roomSettings`, `agentActivity`), Threads (`thread`), Live Panels/Glance
 * (`livePanels`), and URL preview (`url`).
 */
export const EVERYDAY_ALLOWED_RIGHT_PANEL_TABS = [
  "file",
  "agentTasks",
  "routines",
  "agentInfo",
  "roomInfo",
  "roomSettings",
  "thread",
  "taskActivity",
  "agentActivity",
  "livePanels",
  "url",
] as const satisfies readonly PanelTabKind[];

export const ENGINEERING_ALLOWED_RIGHT_PANEL_TABS = [
  ...EVERYDAY_ALLOWED_RIGHT_PANEL_TABS,
  ...ENGINEERING_ONLY_PANEL_TAB_KINDS,
] as const satisfies readonly PanelTabKind[];

const EVERYDAY_ALLOWED_PANEL_SET: ReadonlySet<PanelTabKind> = new Set(
  EVERYDAY_ALLOWED_RIGHT_PANEL_TABS,
);
const ENGINEERING_ALLOWED_PANEL_SET: ReadonlySet<PanelTabKind> = new Set(
  ENGINEERING_ALLOWED_RIGHT_PANEL_TABS,
);

/**
 * Everyday Mode 8-item Settings routes + compatible route aliases.
 * - Appearance & Habits: `general`, `shortcuts`
 * - AI & Voice: `models`, `voice`, `my-rules`
 * - Devices, Files & Privacy: `channels` (aliases `phones`), `system` (aliases
 *   `resources` and `privacy-router`), `about` (aliases `data`)
 */
export const EVERYDAY_SETTINGS_PRIMARY_SEGMENTS = [
  "general",
  "shortcuts",
  "models",
  "voice",
  "my-rules",
  "channels",
  "system",
  "about",
] as const;

export const EVERYDAY_SETTINGS_ALLOWED_SEGMENTS: ReadonlySet<string> = new Set([
  ...EVERYDAY_SETTINGS_PRIMARY_SEGMENTS,
  "phones",
  "resources",
  "privacy-router",
  "data",
]);

export function isEngineeringOnlySettingsSegment(
  segment: string | undefined,
  tab?: string | null,
): boolean {
  if (!segment) return false;
  if (segment === "system" || segment === "resources") {
    return tab === "network" || tab === "hardware" || tab === "usage";
  }
  return !EVERYDAY_SETTINGS_ALLOWED_SEGMENTS.has(segment);
}

export interface InterfaceLayoutPolicy {
  readonly mode: InterfaceMode;
  readonly layoutKind: LayoutKind;
  readonly showPrimaryRail: true;
  readonly primaryRailVariant: LayoutKind;
  readonly showSecondarySidebar: true;
  readonly secondarySidebarVariant: LayoutKind;
  readonly allowPersistentRightPanel: true;
  readonly autoOpenArtifactPreview: true;
  readonly allowedRightPanelTabs: readonly PanelTabKind[];
  readonly showWorkingFolderHeaderEntry: boolean;
  readonly showEngineeringNavItems: boolean;
  readonly showTopbarOnboardingChecklistPill: false;
  readonly showSecondarySidebarChannelTree: boolean;
  readonly showSecondarySidebarCrewControls: boolean;
  readonly showSecondarySidebarAdvancedFilters: boolean;
  readonly showPrimaryRailCustomization: boolean;
  readonly settingsLayout: LayoutKind;
  readonly showSettingsEngineeringTelemetry: boolean;
  readonly showModelEngineeringTelemetry: boolean;
  readonly showVoiceDiagnostics: boolean;
  readonly showSystemEngineeringTabs: boolean;
  readonly showComposerTerminalAction: boolean;
  readonly showIdleComposerNetworkPill: boolean;
  readonly contextGaugeThresholdPercent: number;
  readonly defaultNaturalReading: boolean;
  readonly showTurnCodeDiffDrawer: boolean;
  readonly showLiveRunCliDetails: boolean;
  readonly simplifyApprovalCards: boolean;
  readonly allowEverydayLabsEntries: boolean;
}

const EVERYDAY_POLICY: InterfaceLayoutPolicy = {
  mode: "simple",
  layoutKind: "everyday",
  showPrimaryRail: true,
  primaryRailVariant: "everyday",
  showSecondarySidebar: true,
  secondarySidebarVariant: "everyday",
  allowPersistentRightPanel: true,
  autoOpenArtifactPreview: true,
  allowedRightPanelTabs: EVERYDAY_ALLOWED_RIGHT_PANEL_TABS,
  showWorkingFolderHeaderEntry: true,
  showEngineeringNavItems: false,
  showTopbarOnboardingChecklistPill: false,
  showSecondarySidebarChannelTree: false,
  showSecondarySidebarCrewControls: false,
  showSecondarySidebarAdvancedFilters: false,
  showPrimaryRailCustomization: false,
  settingsLayout: "everyday",
  showSettingsEngineeringTelemetry: false,
  showModelEngineeringTelemetry: false,
  showVoiceDiagnostics: false,
  showSystemEngineeringTabs: false,
  showComposerTerminalAction: false,
  showIdleComposerNetworkPill: false,
  contextGaugeThresholdPercent: 75,
  defaultNaturalReading: true,
  showTurnCodeDiffDrawer: false,
  showLiveRunCliDetails: false,
  simplifyApprovalCards: true,
  allowEverydayLabsEntries: false,
};

const ENGINEERING_POLICY: InterfaceLayoutPolicy = {
  mode: "expert",
  layoutKind: "engineering",
  showPrimaryRail: true,
  primaryRailVariant: "engineering",
  showSecondarySidebar: true,
  secondarySidebarVariant: "engineering",
  allowPersistentRightPanel: true,
  autoOpenArtifactPreview: true,
  allowedRightPanelTabs: ENGINEERING_ALLOWED_RIGHT_PANEL_TABS,
  showWorkingFolderHeaderEntry: false,
  showEngineeringNavItems: true,
  showTopbarOnboardingChecklistPill: false,
  showSecondarySidebarChannelTree: true,
  showSecondarySidebarCrewControls: true,
  showSecondarySidebarAdvancedFilters: true,
  showPrimaryRailCustomization: true,
  settingsLayout: "engineering",
  showSettingsEngineeringTelemetry: true,
  showModelEngineeringTelemetry: true,
  showVoiceDiagnostics: true,
  showSystemEngineeringTabs: true,
  showComposerTerminalAction: true,
  showIdleComposerNetworkPill: false,
  contextGaugeThresholdPercent: 60,
  defaultNaturalReading: false,
  showTurnCodeDiffDrawer: true,
  showLiveRunCliDetails: true,
  simplifyApprovalCards: false,
  allowEverydayLabsEntries: true,
};

/**
 * Single declarative source of truth mapping the persisted `"simple" | "expert"`
 * enum to Everyday / Engineering workspace capabilities.
 */
export function resolveInterfaceLayoutPolicy(
  mode: InterfaceMode,
): InterfaceLayoutPolicy {
  return mode === "simple" ? EVERYDAY_POLICY : ENGINEERING_POLICY;
}

/**
 * Convenience adapter for components reading `useInterfaceMode()`.
 * Defaults to Engineering when rendered outside `InterfaceContext`.
 */
export function resolveLayoutPolicyFromContext(
  mode: { readonly simple?: boolean } | null | undefined,
): InterfaceLayoutPolicy {
  return resolveInterfaceLayoutPolicy(mode?.simple ? "simple" : "expert");
}

export function isRightPanelTabAllowed(
  policy: InterfaceLayoutPolicy,
  kind: PanelTabKind,
): boolean {
  return policy.layoutKind === "everyday"
    ? EVERYDAY_ALLOWED_PANEL_SET.has(kind)
    : ENGINEERING_ALLOWED_PANEL_SET.has(kind);
}

export interface ResolvedVisiblePanelTabs {
  readonly visibleTabs: PanelTab[];
  readonly effectiveActiveTabId: string | null;
  readonly fellBackFromTabId: string | null;
}

/**
 * Filters open right-panel tabs for the active layout policy without mutating
 * the underlying persisted tab store. When hot-switching from Engineering to
 * Everyday while an engineering-only tab (e.g. Herdr Terminal or Collaboration)
 * is active, selects a valid Everyday fallback tab preferring Documents/Files,
 * then Assistant/Room Info, then the most recently activated visible tab.
 */
export function resolveVisibleRightPanelTabs(
  policy: InterfaceLayoutPolicy,
  tabs: readonly PanelTab[],
  activeTabId: string | null,
): ResolvedVisiblePanelTabs {
  if (policy.layoutKind === "engineering") {
    return {
      visibleTabs: [...tabs],
      effectiveActiveTabId: activeTabId,
      fellBackFromTabId: null,
    };
  }

  const visibleTabs = tabs.filter((tab) =>
    isRightPanelTabAllowed(policy, tab.kind),
  );
  if (
    activeTabId &&
    visibleTabs.some((candidate) => candidate.id === activeTabId)
  ) {
    return {
      visibleTabs,
      effectiveActiveTabId: activeTabId,
      fellBackFromTabId: null,
    };
  }

  const fallback =
    visibleTabs.find((tab) => tab.kind === "file") ??
    visibleTabs.find(
      (tab) => tab.kind === "agentInfo" || tab.kind === "roomInfo",
    ) ??
    [...visibleTabs].sort((a, b) => b.lastActivatedAt - a.lastActivatedAt)[0] ??
    null;

  return {
    visibleTabs,
    effectiveActiveTabId: fallback?.id ?? null,
    fellBackFromTabId: activeTabId,
  };
}

export interface PrimaryNavZoneSlice {
  readonly primaryItems: PrimaryNavItemId[];
  readonly utilityItems: PrimaryNavItemId[];
  readonly hiddenItems: PrimaryNavItemId[];
  readonly temporaryActiveItem: PrimaryNavItemId | null;
}

/**
 * Resolves visible primary rail zones for the active layout policy.
 * Engineering Mode preserves the user's customized rail; Everyday Mode presents
 * the 4 core destinations + Everyday More overflow without engineering items.
 */
export function resolvePrimaryNavForPolicy(
  policy: InterfaceLayoutPolicy,
  engineeringZones: PrimaryNavZoneSlice,
  isVisible: (id: PrimaryNavItemId) => boolean,
  activeRouteItemId: PrimaryNavItemId | null,
): PrimaryNavZoneSlice {
  if (policy.primaryRailVariant === "engineering") {
    return engineeringZones;
  }

  const primaryItems: PrimaryNavItemId[] =
    EVERYDAY_PRIMARY_NAV_IDS.filter(isVisible);
  const hiddenItems: PrimaryNavItemId[] =
    EVERYDAY_MORE_NAV_IDS.filter(isVisible);
  const temporaryActiveItem =
    activeRouteItemId &&
    hiddenItems.includes(activeRouteItemId) &&
    isVisible(activeRouteItemId)
      ? activeRouteItemId
      : null;

  return {
    primaryItems,
    utilityItems: [],
    hiddenItems,
    temporaryActiveItem,
  };
}

const ENGINEERING_ONLY_ROUTE_PREFIXES = [
  "/apps/webhooks/",
  "/computers/",
] as const;

function isEngineeringAppsSearch(search: string): boolean {
  if (!search) return false;
  const params = new URLSearchParams(search);
  const tab = params.get("tab")?.trim().toLowerCase();
  const category = params.get("category")?.trim().toLowerCase();
  return tab === "webhooks" || category === "webhooks";
}

/**
 * Returns true when an Everyday user has landed directly on a non-Labs
 * Engineering-only route (such as developer webhooks — including `/apps/webhooks`
 * and its redirect target `/apps?tab=webhooks` / `?category=webhooks` — or
 * computers) via deep link or bookmark. Plain `/apps` is Everyday-accessible,
 * and Labs routes (`/studio`, `/briefing`, `/radio`, `/library/life-alchemy`)
 * are already handled by `ExperimentalRouteGate` so they stay excluded here to
 * avoid stacking duplicate top banners.
 */
export function isEngineeringOnlyRoute(
  pathname: string,
  tenantId: string,
  search = "",
): boolean {
  const normalized = pathname.endsWith("/") ? pathname : `${pathname}/`;
  const tenantIds = [tenantId, encodeURIComponent(tenantId)];
  if (
    tenantIds.some((id) =>
      ENGINEERING_ONLY_ROUTE_PREFIXES.some((prefix) =>
        normalized.startsWith(`/t/${id}${prefix}`),
      ),
    )
  ) {
    return true;
  }
  return (
    isEngineeringAppsSearch(search) &&
    tenantIds.some((id) => normalized === `/t/${id}/apps/`)
  );
}
