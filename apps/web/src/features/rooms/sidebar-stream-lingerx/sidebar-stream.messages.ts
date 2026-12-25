import { defineMessages } from "@/i18n/messages";

export const sidebarStreamMessages = defineMessages("sidebarStreamLingerx", {
  activeFallbackHint: "Section hidden",
  activeFallbackLabel: "Current chat",
  browserPreferenceLabel: "Sidebar view mode and visible sections",
  bucketDone: "Done",
  bucketInProgress: "In progress",
  bucketNeedsAttention: "Needs attention",
  closeCustomizeSections: "Close customize sections",
  customizeSectionsAction: "Customize sidebar sections\u2026",
  customizeSectionsActionWithHidden:
    "Customize sidebar sections ({count} hidden)",
  customizeSectionsBuiltinHeading: "Built-in sections",
  customizeSectionsCustomHeading: "Custom sections",
  customizeSectionsDescription:
    "Choose which sections stay visible in your sidebar. The open chat always stays visible.",
  customizeSectionsStatusModeHint:
    "Section visibility applies in Default sections view.",
  customizeSectionsTitle: "Customize sidebar sections",
  hiddenSectionsSummary: {
    one: "{count} section hidden",
    other: "{count} sections hidden",
  },
  manageHiddenSections: "Customize",
  restoreDefaults: "Restore defaults",
  sectionActiveNote: "Active chat stays visible",
  sectionAgents: "Helpers",
  sectionArchived: "Archived",
  sectionGroups: "Group rooms",
  sectionPinned: "Pinned",
  sectionRunning: "Running",
  sectionSnoozed: "Snoozed",
  statusBucketAria: "{label} ({count})",
  statusViewChipLabel: "Grouped by status",
  statusViewSwitchBack: "Switch to default sections",
  switchToDefaultView: "Switch to default sections",
  toggleSectionVisibility: "Show {name} section",
  viewModeDefault: "Default sections",
  viewModeLabel: "View mode",
  viewModeStatus: "Group by status",
});
