import { describe, expect, it } from "vitest";

import type { PanelTab } from "../task-sidebar/panel-tab-types";
import {
  ENGINEERING_ONLY_NAV_IDS,
  ENGINEERING_ONLY_PANEL_TAB_KINDS,
  EVERYDAY_ALLOWED_RIGHT_PANEL_TABS,
  EVERYDAY_MORE_NAV_IDS,
  EVERYDAY_PRIMARY_NAV_IDS,
  EVERYDAY_SETTINGS_ALLOWED_SEGMENTS,
  EVERYDAY_SETTINGS_PRIMARY_SEGMENTS,
  isEngineeringOnlyRoute,
  isEngineeringOnlySettingsSegment,
  isRightPanelTabAllowed,
  resolveInterfaceLayoutPolicy,
  resolveLayoutPolicyFromContext,
  resolvePrimaryNavForPolicy,
  resolveVisibleRightPanelTabs,
} from "./layout-policy";

function makeTab(
  id: string,
  kind: PanelTab["kind"],
  lastActivatedAt = 100,
): PanelTab {
  return {
    id,
    kind,
    title: id,
    lastActivatedAt,
  };
}

describe("interface layout policy", () => {
  it("resolves Everyday Mode ('simple') into a complete knowledge-work workspace policy", () => {
    const policy = resolveInterfaceLayoutPolicy("simple");
    expect(policy.mode).toBe("simple");
    expect(policy.layoutKind).toBe("everyday");
    expect(policy.showPrimaryRail).toBe(true);
    expect(policy.primaryRailVariant).toBe("everyday");
    expect(policy.showSecondarySidebar).toBe(true);
    expect(policy.secondarySidebarVariant).toBe("everyday");
    expect(policy.allowPersistentRightPanel).toBe(true);
    expect(policy.autoOpenArtifactPreview).toBe(true);
    expect(policy.showWorkingFolderHeaderEntry).toBe(true);
    expect(policy.showEngineeringNavItems).toBe(false);
    expect(policy.showTopbarOnboardingChecklistPill).toBe(false);
    expect(policy.showSecondarySidebarChannelTree).toBe(false);
    expect(policy.showSecondarySidebarCrewControls).toBe(false);
    expect(policy.showSecondarySidebarAdvancedFilters).toBe(false);
    expect(policy.showPrimaryRailCustomization).toBe(false);
    expect(policy.settingsLayout).toBe("everyday");
    expect(policy.showSettingsEngineeringTelemetry).toBe(false);
    expect(policy.showModelEngineeringTelemetry).toBe(false);
    expect(policy.showVoiceDiagnostics).toBe(false);
    expect(policy.showSystemEngineeringTabs).toBe(false);
    expect(policy.showComposerTerminalAction).toBe(false);
    expect(policy.showIdleComposerNetworkPill).toBe(false);
    expect(policy.contextGaugeThresholdPercent).toBe(75);
    expect(policy.defaultNaturalReading).toBe(true);
    expect(policy.showTurnCodeDiffDrawer).toBe(false);
    expect(policy.showLiveRunCliDetails).toBe(false);
    expect(policy.simplifyApprovalCards).toBe(true);
    expect(policy.allowEverydayLabsEntries).toBe(false);
    expect(policy.allowedRightPanelTabs).toEqual(
      EVERYDAY_ALLOWED_RIGHT_PANEL_TABS,
    );
    for (const restricted of ENGINEERING_ONLY_PANEL_TAB_KINDS) {
      expect(isRightPanelTabAllowed(policy, restricted)).toBe(false);
    }
    expect(isRightPanelTabAllowed(policy, "file")).toBe(true);
    expect(isRightPanelTabAllowed(policy, "agentTasks")).toBe(true);
    expect(isRightPanelTabAllowed(policy, "routines")).toBe(true);
    expect(isRightPanelTabAllowed(policy, "agentInfo")).toBe(true);
  });

  it("resolves Engineering Mode ('expert') with full rail, sidebar, and right-panel tabs", () => {
    const policy = resolveInterfaceLayoutPolicy("expert");
    expect(policy.mode).toBe("expert");
    expect(policy.layoutKind).toBe("engineering");
    expect(policy.showPrimaryRail).toBe(true);
    expect(policy.primaryRailVariant).toBe("engineering");
    expect(policy.showSecondarySidebar).toBe(true);
    expect(policy.secondarySidebarVariant).toBe("engineering");
    expect(policy.allowPersistentRightPanel).toBe(true);
    expect(policy.autoOpenArtifactPreview).toBe(true);
    expect(policy.showWorkingFolderHeaderEntry).toBe(false);
    expect(policy.showEngineeringNavItems).toBe(true);
    expect(policy.showTopbarOnboardingChecklistPill).toBe(false);
    expect(policy.showSecondarySidebarChannelTree).toBe(true);
    expect(policy.showSecondarySidebarCrewControls).toBe(true);
    expect(policy.showSecondarySidebarAdvancedFilters).toBe(true);
    expect(policy.showPrimaryRailCustomization).toBe(true);
    expect(policy.settingsLayout).toBe("engineering");
    expect(policy.showSettingsEngineeringTelemetry).toBe(true);
    expect(policy.showModelEngineeringTelemetry).toBe(true);
    expect(policy.showVoiceDiagnostics).toBe(true);
    expect(policy.showSystemEngineeringTabs).toBe(true);
    expect(policy.showComposerTerminalAction).toBe(true);
    expect(policy.showIdleComposerNetworkPill).toBe(false);
    expect(policy.contextGaugeThresholdPercent).toBe(60);
    expect(policy.defaultNaturalReading).toBe(false);
    expect(policy.showTurnCodeDiffDrawer).toBe(true);
    expect(policy.showLiveRunCliDetails).toBe(true);
    expect(policy.simplifyApprovalCards).toBe(false);
    expect(policy.allowEverydayLabsEntries).toBe(true);
    for (const kind of [
      ...EVERYDAY_ALLOWED_RIGHT_PANEL_TABS,
      ...ENGINEERING_ONLY_PANEL_TAB_KINDS,
    ]) {
      expect(isRightPanelTabAllowed(policy, kind)).toBe(true);
    }
  });

  it("defaults to Engineering when InterfaceContext is absent", () => {
    expect(resolveLayoutPolicyFromContext(null).layoutKind).toBe("engineering");
    expect(resolveLayoutPolicyFromContext(undefined).layoutKind).toBe(
      "engineering",
    );
    expect(resolveLayoutPolicyFromContext({ simple: false }).layoutKind).toBe(
      "engineering",
    );
    expect(resolveLayoutPolicyFromContext({ simple: true }).layoutKind).toBe(
      "everyday",
    );
  });

  it("filters Everyday primary rail to 4 core items + Everyday More with Studio and without Connectors", () => {
    const everyday = resolveInterfaceLayoutPolicy("simple");
    const engineering = resolveInterfaceLayoutPolicy("expert");
    const customEngineeringZones = {
      primaryItems: ["messages", "studio", "connectors"] as const,
      utilityItems: ["action-center"] as const,
      hiddenItems: ["library", "routines", "wiki", "pulse"] as const,
      temporaryActiveItem: null,
    };

    const everydayResult = resolvePrimaryNavForPolicy(
      everyday,
      {
        primaryItems: [...customEngineeringZones.primaryItems],
        utilityItems: [...customEngineeringZones.utilityItems],
        hiddenItems: [...customEngineeringZones.hiddenItems],
        temporaryActiveItem: null,
      },
      () => true,
      "studio",
    );
    expect(everydayResult.primaryItems).toEqual([...EVERYDAY_PRIMARY_NAV_IDS]);
    expect(everydayResult.hiddenItems).toEqual([...EVERYDAY_MORE_NAV_IDS]);
    expect(everydayResult.utilityItems).toEqual([]);
    expect(everydayResult.temporaryActiveItem).toBe("studio");
    expect(everydayResult.hiddenItems).toContain("studio");
    for (const engId of ENGINEERING_ONLY_NAV_IDS) {
      expect(everydayResult.primaryItems).not.toContain(engId);
      expect(everydayResult.hiddenItems).not.toContain(engId);
    }

    const everydayWikiActive = resolvePrimaryNavForPolicy(
      everyday,
      {
        primaryItems: [...customEngineeringZones.primaryItems],
        utilityItems: [...customEngineeringZones.utilityItems],
        hiddenItems: [...customEngineeringZones.hiddenItems],
        temporaryActiveItem: null,
      },
      () => true,
      "wiki",
    );
    expect(everydayWikiActive.temporaryActiveItem).toBe("wiki");

    const engineeringResult = resolvePrimaryNavForPolicy(
      engineering,
      {
        primaryItems: [...customEngineeringZones.primaryItems],
        utilityItems: [...customEngineeringZones.utilityItems],
        hiddenItems: [...customEngineeringZones.hiddenItems],
        temporaryActiveItem: null,
      },
      () => true,
      "studio",
    );
    expect(engineeringResult.primaryItems).toEqual([
      "messages",
      "studio",
      "connectors",
    ]);
  });

  it("falls back cleanly from Engineering-only right tabs when switching to Everyday Mode", () => {
    const everyday = resolveInterfaceLayoutPolicy("simple");
    const terminalTab = makeTab("terminals:current", "terminals", 300);
    const docTab = makeTab("file:doc-1", "file", 200);
    const infoTab = makeTab("agentInfo:agent-1", "agentInfo", 100);

    // Prefer open document tab over agentInfo when falling back from terminals.
    const withDoc = resolveVisibleRightPanelTabs(
      everyday,
      [infoTab, docTab, terminalTab],
      terminalTab.id,
    );
    expect(withDoc.visibleTabs.map((tab) => tab.id)).toEqual([
      infoTab.id,
      docTab.id,
    ]);
    expect(withDoc.effectiveActiveTabId).toBe(docTab.id);
    expect(withDoc.fellBackFromTabId).toBe(terminalTab.id);

    // Fall back to agentInfo when no document tab is open.
    const withInfoOnly = resolveVisibleRightPanelTabs(
      everyday,
      [infoTab, terminalTab],
      terminalTab.id,
    );
    expect(withInfoOnly.visibleTabs.map((tab) => tab.id)).toEqual([infoTab.id]);
    expect(withInfoOnly.effectiveActiveTabId).toBe(infoTab.id);
    expect(withInfoOnly.fellBackFromTabId).toBe(terminalTab.id);

    // Signal null fallback when only engineering tabs are open so caller can seed a valid tab.
    const onlyTerminal = resolveVisibleRightPanelTabs(
      everyday,
      [terminalTab],
      terminalTab.id,
    );
    expect(onlyTerminal.visibleTabs).toEqual([]);
    expect(onlyTerminal.effectiveActiveTabId).toBeNull();
    expect(onlyTerminal.fellBackFromTabId).toBe(terminalTab.id);

    // Switching back to Engineering restores full tab list and active terminal tab.
    const engineering = resolveInterfaceLayoutPolicy("expert");
    const restored = resolveVisibleRightPanelTabs(
      engineering,
      [infoTab, docTab, terminalTab],
      terminalTab.id,
    );
    expect(restored.visibleTabs.map((tab) => tab.id)).toEqual([
      infoTab.id,
      docTab.id,
      terminalTab.id,
    ]);
    expect(restored.effectiveActiveTabId).toBe(terminalTab.id);
    expect(restored.fellBackFromTabId).toBeNull();
  });

  it("identifies Engineering-only routes for the direct-link banner without duplicating Labs route gates", () => {
    expect(isEngineeringOnlyRoute("/t/tenant-1/studio", "tenant-1")).toBe(
      false,
    );
    expect(
      isEngineeringOnlyRoute("/t/tenant-1/studio/session-2", "tenant-1"),
    ).toBe(false);
    expect(isEngineeringOnlyRoute("/t/tenant-1/briefing", "tenant-1")).toBe(
      false,
    );
    expect(isEngineeringOnlyRoute("/t/tenant-1/radio", "tenant-1")).toBe(false);
    expect(isEngineeringOnlyRoute("/t/tenant-1/apps", "tenant-1")).toBe(false);
    expect(isEngineeringOnlyRoute("/t/tenant-1/apps/", "tenant-1")).toBe(false);
    expect(
      isEngineeringOnlyRoute("/t/tenant-1/apps", "tenant-1", "?tab=connectors"),
    ).toBe(false);
    expect(
      isEngineeringOnlyRoute(
        "/t/tenant-1/apps",
        "tenant-1",
        "?category=productivity",
      ),
    ).toBe(false);
    expect(
      isEngineeringOnlyRoute("/t/tenant-1/apps", "tenant-1", "?tab=webhooks"),
    ).toBe(true);
    expect(
      isEngineeringOnlyRoute("/t/tenant-1/apps/", "tenant-1", "?tab=Webhooks"),
    ).toBe(true);
    expect(
      isEngineeringOnlyRoute(
        "/t/tenant-1/apps",
        "tenant-1",
        "?category=%20webhooks%20",
      ),
    ).toBe(true);
    expect(
      isEngineeringOnlyRoute("/t/tenant%20a/apps", "tenant a", "?tab=webhooks"),
    ).toBe(true);
    expect(
      isEngineeringOnlyRoute("/t/tenant-1/apps/webhooks", "tenant-1"),
    ).toBe(true);
    expect(
      isEngineeringOnlyRoute("/t/tenant-1/apps/webhooks/logs", "tenant-1"),
    ).toBe(true);
    expect(
      isEngineeringOnlyRoute(
        "/t/tenant-1/library",
        "tenant-1",
        "?tab=webhooks",
      ),
    ).toBe(false);
    expect(isEngineeringOnlyRoute("/t/tenant-1/computers", "tenant-1")).toBe(
      true,
    );
    expect(
      isEngineeringOnlyRoute("/t/tenant-1/rooms/room-1/chat", "tenant-1"),
    ).toBe(false);
    expect(isEngineeringOnlyRoute("/t/tenant-1/library", "tenant-1")).toBe(
      false,
    );
    expect(isEngineeringOnlyRoute("/t/tenant-1/automations", "tenant-1")).toBe(
      false,
    );
  });

  it("defines the 8 Everyday Settings segments and classifies Engineering-only settings routes", () => {
    expect(EVERYDAY_SETTINGS_PRIMARY_SEGMENTS).toEqual([
      "general",
      "shortcuts",
      "models",
      "voice",
      "my-rules",
      "channels",
      "system",
      "about",
    ]);
    for (const seg of EVERYDAY_SETTINGS_PRIMARY_SEGMENTS) {
      expect(EVERYDAY_SETTINGS_ALLOWED_SEGMENTS.has(seg)).toBe(true);
      expect(isEngineeringOnlySettingsSegment(seg)).toBe(false);
    }
    expect(isEngineeringOnlySettingsSegment("phones")).toBe(false);
    expect(isEngineeringOnlySettingsSegment("resources")).toBe(false);
    expect(isEngineeringOnlySettingsSegment("privacy-router")).toBe(false);
    expect(EVERYDAY_SETTINGS_ALLOWED_SEGMENTS.has("data")).toBe(true);
    expect(isEngineeringOnlySettingsSegment("data")).toBe(false);
    for (const engSeg of [
      "mcp",
      "skills",
      "tools",
      "gateway",
      "computers",
      "labs",
      "recovery",
      "modules",
    ]) {
      expect(isEngineeringOnlySettingsSegment(engSeg)).toBe(true);
    }
  });
});
