import { defineMessages } from "@/i18n/messages";

/**
 * Personal Knowledge Base (Wiki) lossless version rollback UI copy.
 * Everyday wording avoids version-control jargon; Engineering mode surfaces
 * structured version and revision identifiers for power users.
 */
export const wikiRollbackMessages = defineMessages("wikiRollback", {
  restoredFromBadge: "Restored from v{version}",
  restoreThisVersion: "Restore this version",
  versionNumber: "v{version}",

  viewModeLabel: "Detail level",
  everydayMode: "Everyday",
  engineeringMode: "Engineering",
  engineeringVersionId: "Version ID",
  engineeringBaseVersionId: "Restored base",
  engineeringContentHash: "Content digest",
  engineeringSourceTag: "Provenance",

  confirmTitle: "Restore version v{version}?",
  confirmDescriptionEveryday:
    "Your page will switch back to this version as a new latest snapshot, so every earlier version stays safe.",
  confirmDescriptionEngineering:
    "Appends a lossless version reusing v{version} content with optimistic lock check on {expectedVersionId}.",
  diffBeforeLabel: "Current (v{version})",
  diffAfterLabel: "Restoring (v{version})",
  loadingDiff: "Loading version comparison...",
  diffLoadFailed: "Could not load version content for comparison.",
  retryLoadDiff: "Retry",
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
