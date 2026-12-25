import { defineMessages } from "@/i18n/messages";

/**
 * Dual-mode Everyday / Engineering workspace strings.
 * Chinese translations live exclusively in
 * `apps/web/src/i18n/locales/lingerx/interface-layout.zh-CN.json` so base
 * `zh-CN.json` stays untouched (0 B delta).
 */
export const interfaceLayoutMessages = defineMessages("interfaceLayout", {
  sectionTitle: "Interface Layout",
  sectionDescription:
    "Switch anytime without restarting. Drafts, open documents, and running tasks stay intact.",
  everydayMode: "Everyday Mode",
  everydayShort: "Everyday",
  everydaySummary:
    "Focused on conversations, documents, and daily automations in a calm workspace.",
  engineeringMode: "Engineering Mode",
  engineeringShort: "Engineering",
  engineeringSummary:
    "Full workspace with terminals, multi-channel trees, and developer tools.",
  gatewayMode: "Gateway Mode",
  activeBadge: "Current",
  switchToEngineering: "Switch to Engineering",
  switchToEveryday: "Switch to Everyday",
  switchToEngineeringFull: "Switch to Engineering Mode",
  switchToEverydayFull: "Switch to Everyday Mode",
  engineeringRouteNotice: "This page belongs to Engineering Mode.",
  engineeringRouteCta: "Switch to Engineering Mode",
  workingFolderLabel: "Working folder",
  workingFolderShort: "Folder",
  workingFolderOpen: "Open folder",
  workingFolderChange: "Change folder…",
  workingFolderReset: "Use default folder",
  workingFolderDefaultHint: "Default assistant folder",
  workingFolderCustomHint: "Custom folder",
  workingFolderUnavailable: "Available in the desktop app",
  workingFolderOpenFailed: "Could not open the folder.",
  workingFolderChangeFailed: "Could not change the folder.",
  workingFolderUpdated: "Working folder updated.",
  onboardingChecklistMenu: "Getting started checklist ({done}/{total})",
  backToEverydayChat: "Back to Everyday Mode",
  showAllEngineeringSettings: "Show all Engineering settings",
  hideAllEngineeringSettings: "Back to Everyday settings",
});
