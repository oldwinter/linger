import { defineMessages } from "@/i18n/messages";

/**
 * Personal Knowledge Base (Wiki) lossless version rollback UI copy.
 * Everyday wording avoids version-control jargon; Engineering mode surfaces
 * structured version and revision identifiers for power users.
 */
export const wikiRollbackMessages = defineMessages("wikiRollback", {
  evolutionTimeline: "Version history",
  exportPage: "Export",

  timelineTitle: "Version history",
  timelineDescriptionEveryday:
    "Review earlier snapshots of this Wiki page and restore any version without losing history.",
  timelineDescriptionEngineering:
    "Inspect immutable Wiki page versions, provenance tags, and lossless rollback targets.",
  closeTimeline: "Close version history",
  loadingVersions: "Loading version history...",
  noVersions: "No saved versions yet.",
  versionsLoadFailed: "Could not load version history.",

  currentBadge: "Current",
  restoredFromBadge: "Restored from v{version}",
  versionNumber: "v{version}",
  restoreThisVersion: "Restore this version",
  selectVersionHint: "Select a version to inspect its content.",
  previewLoading: "Loading version content...",
  previewLoadFailed: "Could not load this version.",
  previewEmpty: "This version is empty.",

  viewModeLabel: "Detail level",
  everydayMode: "Everyday",
  engineeringMode: "Engineering",
  engineeringVersionId: "Version ID",
  engineeringBaseVersionId: "Restored base",
  engineeringContentHash: "Content digest",
  engineeringSourceTag: "Provenance",
  engineeringRevisionId: "Wiki revision",

  confirmTitle: "Restore version v{version}?",
  confirmDescriptionEveryday:
    "Your page will switch back to this version as a new latest snapshot, so every earlier version stays safe.",
  confirmDescriptionEngineering:
    "Appends a lossless version reusing v{version} content with optimistic lock check on {expectedVersionId}.",
  diffBeforeLabel: "Current (v{version})",
  diffAfterLabel: "After restore (v{version})",
  diffChangesSummary: "+{added} / -{removed} lines",
  diffNoChanges: "This version already matches the current page content.",
  diffExpandContext: "Show {count} unchanged lines",
  diffCollapseContext: "Hide unchanged lines",
  confirmAction: "Restore version",
  restoringAction: "Restoring...",
  cancelAction: "Cancel",

  conflictVersionChangedTitle: "This page changed while you were reviewing",
  conflictVersionChangedBody:
    "A newer version is now active. Refresh to compare against the latest page before restoring.",
  conflictVersionChangedBodyVersion:
    "Version v{version} is now active. Refresh to compare against the latest page before restoring.",
  conflictRefreshInProgressTitle: "Personal Wiki is refreshing right now",
  conflictRefreshInProgressBody:
    "Wait a moment for the active refresh to finish, then refresh and compare again.",
  refreshAndRecompare: "Refresh & Re-compare",
  refreshingLatest: "Refreshing...",
  rollbackFailed: "Could not restore this version.",

  alreadyCurrentToast: "Already up to date. No new version was needed.",
  restoredToastTitle: "Restored v{fromVersion} as v{newVersion}",
  restoredToastSubtitle: "Full version history preserved.",
  undoRestore: "Undo",
  undoingRestore: "Undoing...",
  undoSuccessToast: "Reverted back to v{version}.",
  undoFailedToast: "Could not undo the restore.",
  dismissNotice: "Dismiss",
});
