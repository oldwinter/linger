import type { ComponentType } from "react";

export type SettingsRouteKey =
  | "layout"
  | "general"
  | "my-rules-review"
  | "my-rules"
  | "shortcuts"
  | "rule-changes"
  | "computer-can-do"
  | "computers"
  | "models"
  | "system-models"
  | "phones"
  | "voice"
  | "services"
  | "system"
  | "privacy-router"
  | "ambient-recall"
  | "model-arena"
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
    case "shortcuts":
      return {
        Component: (await import("@/features/settings/shortcuts-settings-page"))
          .ShortcutsSettingsPage,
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
        Component: (await import("@/features/local-models/local-models-page"))
          .ModelsPage,
      };
    case "system-models":
      return {
        Component: (await import("@/features/settings/system-models-page"))
          .SystemModelsPage,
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
    case "privacy-router":
      return {
        Component: (
          await import("@/features/privacy-router/privacy-router-page")
        ).PrivacyRouterPage,
      };
    case "ambient-recall":
      return {
        Component: (
          await import("@/features/ambient-recall/ambient-recall-page")
        ).AmbientRecallPage,
      };
    case "model-arena":
      return {
        Component: (
          await import("@/features/model-arena-forge/model-arena-forge-page")
        ).ModelArenaForgePage,
      };
    case "about":
      return {
        Component: (await import("@/features/settings/about-settings-page"))
          .AboutSettingsPage,
      };
  }
}
