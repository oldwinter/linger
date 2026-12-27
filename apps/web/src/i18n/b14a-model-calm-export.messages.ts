import { defineMessages } from "@/i18n/messages";

/**
 * Isolated copy shard for B14a:
 * - Remembered thinking depth per Agent & model
 * - One-click reset to default model
 * - Appearance power saving mode
 * - Independent Side Chat & /btw Markdown export
 */
export const b14aModelCalmExportMessages = defineMessages(
  "b14aModelCalmExport",
  {
    // Sub-Feature 1: Remembered reasoning effort per Agent & model
    browserPreferenceLabel: "Remembered thinking depth per Agent and model",

    // Sub-Feature 2: One-click reset to default model
    resetToDefaultModel: "Reset to default model",
    resetToDefaultModelWithName: "Reset to default ({name})",
    resetToDefaultModelAria: "Reset model to default ({name})",

    // Sub-Feature 3: Appearance Power Saving / Low-Power Mode
    powerSavingTitle: "Power saving mode",
    powerSavingDescription:
      "Lower streaming refresh cadence and pause idle animations to save laptop battery and reduce heat.",
    powerSavingToggleLabel: "Toggle power saving mode",
    powerSavingOnBadge: "Active",
    powerSavingOffBadge: "Off",

    // Sub-Feature 4: Side Chat & /btw Markdown export
    exportMarkdownAction: "Export Markdown",
    exportMarkdownAria: "Export {title} as Markdown",
    exportBtwMarkdownAria: "Export /btw side cabin as Markdown",
    exportMarkdownEmptyNotice: "Nothing to export yet — send a message first.",
    exportMarkdownSuccessNotice: "Exported Markdown ({filename}).",
    exportMarkdownFailedNotice: "Could not export Markdown right now.",
    exportMarkdownExporting: "Exporting Markdown…",
    exportMarkdownHeadingParent: "Parent Room",
    exportMarkdownHeadingExportedAt: "Exported",
    exportMarkdownHeadingMessages: "Messages",
    exportMarkdownDefaultSideChatTitle: "Side Chat",
    exportMarkdownDefaultBtwTitle: "/btw Side Cabin",
  },
);
