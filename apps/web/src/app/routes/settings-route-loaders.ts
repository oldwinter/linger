import type { ComponentType } from "react";

export type SettingsRouteKey =
  | "layout"
  | "account"
  | "my-rules-review"
  | "my-rules"
  | "shortcuts"
  | "rule-changes"
  | "computer-can-do"
  | "computers"
  | "models"
  | "phones"
  | "voice"
  | "system"
  | "local-arena"
  | "privacy-router"
  | "ambient-recall"
  | "voice-companion"
  | "model-arena"
  | "language";

export async function loadSettingsRoute(
  key: SettingsRouteKey,
): Promise<{ Component: ComponentType }> {
  switch (key) {
    case "layout":
      return {
        Component: (await import("@/features/settings/settings-page"))
          .SettingsLayout,
      };
    case "account":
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
    case "system":
      return {
        Component: (
          await import("@/features/system-monitor/system-monitor-page")
        ).SystemMonitorPage,
      };
    case "local-arena":
      return {
        Component: (await import("@/features/local-arena/local-arena-page"))
          .LocalArenaPage,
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
    case "voice-companion":
      return {
        Component: (
          await import("@/features/voice-companion/voice-companion-page")
        ).VoiceCompanionPage,
      };
    case "model-arena":
      return {
        Component: (
          await import("@/features/model-arena-forge/model-arena-forge-page")
        ).ModelArenaForgePage,
      };
    case "language":
      return {
        Component: (await import("@/features/settings/language-settings-page"))
          .LanguageSettingsPage,
      };
  }
}
