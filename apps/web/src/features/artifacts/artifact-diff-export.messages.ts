import { defineMessages } from "@/i18n/messages";

/** Artifact version diff, last-viewed change banner, lossless restore, and offline multi-format export copy. */
export const artifactDiffExportMessages = defineMessages("artifactDiffExport", {
  // Change banner since last viewed.
  changedSinceVersion: {
    one: "Changed in {count} place since v{version}",
    other: "Changed in {count} places since v{version}",
  },
  updatedSinceVersion: "Updated since v{version}",
  compareChanges: "Before / After",
  markAsRead: "Mark as read",
  dismissBanner: "Dismiss change notice",

  // Mode toggle & comparison controls.
  previewMode: "Preview",
  beforeAfterMode: "Before / After",
  viewModeLabel: "Artifact view mode",
  unifiedDiff: "Unified",
  splitDiff: "Side by side",
  diffLayoutLabel: "Comparison layout",
  comparingVersions: "Comparing v{from} to v{to}",
  compareFromLabel: "Baseline version",
  versionOption: "v{version}",
  currentVersionOption: "v{version} (current)",
  latestBadge: "Latest",
  diffSummaryStats: "+{added} / -{removed}",
  changedHunksCount: {
    one: "{count} change",
    other: "{count} changes",
  },
  noDifferences: "No text differences between these versions.",
  diffUnavailable:
    "Before / After comparison is available for text, Markdown, and HTML artifacts.",
  loadingComparison: "Loading version comparison...",
  comparisonLoadFailed: "Could not load the selected version for comparison.",
  largeDiffFallback:
    "This file is large, so only changed summary blocks are shown to keep the view responsive.",
  beforeColumnHeader: "Before (v{version})",
  afterColumnHeader: "After (v{version})",

  // Lossless version restore.
  restoreThisVersion: "Restore this version",
  restoringVersion: "Restoring...",
  restoreVersionHint: "Creates a new latest version without erasing history",
  restoreSuccess: "Restored v{from} as v{to}. Full version history preserved.",
  restoreFailed: "Could not restore this version. Please try again.",
  restoreConflict:
    "A newer version was saved in the meantime. Reload and try restoring again.",

  // Offline multi-format export menu & toasts.
  exportMenuLabel: "Export",
  exportMenuTitle: "Export offline copy",
  exportOfflineCaption: "100% local offline export",
  exportFormatMd: "Clean Markdown (.md)",
  exportFormatDocx: "Word Document (.docx)",
  exportFormatPptx: "PowerPoint Deck (.pptx)",
  exportFormatPdf: "PDF Document (.pdf)",
  exportFormatPng: "Full-Page Image (.png)",
  exportingFormat: "Exporting {format}...",
  exportSuccess: "Exported {filename}",
  exportPdfPrintOpened: "Prepared offline PDF print view for {filename}",
  exportFailed: "Export failed. Please try again.",
  exportTooLarge:
    "This artifact is too large for local offline export (maximum {maxMiB} MiB).",
  exportTooManyBlocks:
    "This artifact has too many sections for local offline export.",
  exportShowInFinder: "Show in Finder",
  exportShowInExplorer: "Show in Explorer",
  exportShowInFileManager: "Show in File Manager",
  exportRevealFailed: "Could not open the exported file location.",

  // Settings -> Browser preferences entry.
  browserPreferenceLabel: "Last-viewed artifact versions",
});
