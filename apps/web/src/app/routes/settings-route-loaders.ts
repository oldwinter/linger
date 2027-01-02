import type { ComponentType } from "react";

export type SettingsRouteKey =
  | "layout"
  | "general"
  | "data"
  | "companion"
  | "trust-network"
  | "team-bots"
  | "my-rules-review"
  | "my-rules"
  | "skills"
  | "shortcuts"
  | "point-chat"
  | "recovery"
  | "rule-changes"
  | "computer-can-do"
  | "computers"
  | "models"
  | "gateway"
  | "system-models"
  | "phones"
  | "voice"
  | "services"
  | "system"
  | "resources"
  | "privacy-router"
  | "enterprise"
  | "extensions"
  | "connected-apps"
  | "modules"
  | "knowledge-vaults"
  | "mcp"
  | "plugins"
  | "tools-layout"
  | "tools-detail"
  | "labs"
  | "about";

export async function loadSettingsRoute(
  key: SettingsRouteKey,
): Promise<{ Component: ComponentType }> {
  switch (key) {
    case "layout":
      return {
        Component: (await import("@/features/settings/settings-page"))
          .SettingsLayout,
      };
    case "general":
      return {
        Component: (await import("@/features/settings/account-settings-page"))
          .AccountSettingsPage,
      };
    case "data":
      return {
        Component: (
          await import("@/features/settings/data-migration-settings-page")
        ).DataMigrationSettingsPage,
      };
    case "companion":
      return {
        Component: (
          await import("@/features/companion/companion-settings-page")
        ).CompanionSettingsPage,
      };
    case "trust-network":
      return {
        Component: (await import("@/features/trust-network/trust-network-page"))
          .TrustNetworkPage,
      };
    case "team-bots":
      return {
        Component: (
          await import("@/features/settings/models-hub-lingerx/settings-redirects")
        ).TeamBotsEnterpriseRedirect,
      };
    case "my-rules-review":
      return {
        Component: (await import("@/features/settings/shadow-rule-review-page"))
          .ShadowRuleReviewPage,
      };
    case "my-rules":
      return {
        Component: (await import("@/features/settings/my-rules-page"))
          .MyRulesPage,
      };
    case "skills":
      return {
        Component: (await import("@/features/skills/skills-settings-page"))
          .SkillsSettingsPage,
      };
    case "shortcuts":
      return {
        Component: (await import("@/features/settings/shortcuts-settings-page"))
          .ShortcutsSettingsPage,
      };
    case "point-chat":
      return {
        Component: (
          await import("@/features/settings/point-chat-settings-page")
        ).PointChatSettingsPage,
      };
    case "recovery":
      return {
        Component: (
          await import("@/features/vault-recovery/vault-recovery-page")
        ).VaultRecoveryPage,
      };
    case "rule-changes":
      return {
        Component: (await import("@/features/settings/rule-next-page"))
          .RuleNextPage,
      };
    case "computer-can-do":
      return {
        Component: (
          await import("@/features/local-computer/computer-can-do-page")
        ).ComputerCanDoPage,
      };
    case "computers":
      return {
        Component: (await import("@/features/local-computer/computers-page"))
          .ComputersPage,
      };
    case "models":
      return {
        Component: (
          await import("@/features/settings/models-hub-lingerx/models-hub-page")
        ).ModelsHubPage,
      };
    case "gateway":
      return {
        Component: (
          await import("@/features/settings/models-hub-lingerx/settings-redirects")
        ).GatewayHubRedirect,
      };
    case "system-models":
      return {
        Component: (
          await import("@/features/settings/models-hub-lingerx/settings-redirects")
        ).SystemModelsHubRedirect,
      };
    case "phones":
      return {
        Component: (await import("@/features/settings/phones-settings-page"))
          .PhonesSettingsPage,
      };
    case "voice":
      return {
        Component: (
          await import("@/features/voice-settings/voice-settings-page")
        ).VoiceSettingsPage,
      };
    case "services":
      return {
        Component: (await import("@/features/settings/services-settings-page"))
          .ServicesSettingsPage,
      };
    case "system":
      return {
        Component: (
          await import("@/features/system-monitor/system-monitor-page")
        ).SystemMonitorPage,
      };
    case "resources":
      return {
        Component: (
          await import("@/features/resource-manager/resources-settings-route")
        ).ResourcesSettingsPage,
      };
    case "privacy-router":
      return {
        Component: (
          await import("@/features/privacy-router/privacy-router-page")
        ).PrivacyRouterPage,
      };
    case "enterprise":
      return {
        Component: (
          await import("@/features/enterprise/enterprise-settings-page")
        ).EnterpriseSettingsPage,
      };
    case "extensions":
      return {
        Component: (
          await import("@/features/settings/tools-lingerx/extensions-hub-page")
        ).ExtensionsHubPage,
      };
    case "connected-apps":
      return {
        Component: (
          await import("@/features/settings/models-hub-lingerx/settings-redirects")
        ).ConnectedAppsExtensionsRedirect,
      };
    case "modules":
      return {
        Component: (
          await import("@/features/core-modules/core-modules-settings-page")
        ).CoreModulesSettingsPage,
      };
    case "knowledge-vaults":
      return {
        Component: (
          await import("@/features/local-vaults/local-vaults-settings-page")
        ).LocalVaultsSettingsPage,
      };
    case "mcp":
      return {
        Component: (
          await import("@/features/settings/tools-lingerx/settings-mcp-page")
        ).SettingsMcpPage,
      };
    case "plugins":
      return {
        Component: (await import("@/features/plugins/plugins-page"))
          .PluginsPage,
      };
    case "tools-layout":
      return {
        Component: (
          await import("@/features/settings/tools-lingerx/settings-tools-layout")
        ).SettingsToolsLayout,
      };
    case "tools-detail":
      return {
        Component: (
          await import("@/features/settings/tools-lingerx/settings-tool-detail-page")
        ).SettingsToolDetailPage,
      };
    case "labs":
      return {
        Component: (await import("@/features/labs/labs-settings-page"))
          .LabsSettingsPage,
      };
    case "about":
      return {
        Component: (await import("@/features/settings/about-settings-page"))
          .AboutSettingsPage,
      };
  }
}
