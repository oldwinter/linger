import { defineMessages } from "@/i18n/messages";

export const storageHistoryReclaimMessages = defineMessages(
  "storageHistoryReclaim",
  {
    sectionTitle: "Historical task cleanup",
    sectionSubtitle:
      "Review idle task caches, archived tasks, and rebuildable workspace copies. Deliverables are never deleted automatically.",
    idleThresholdLabel: "Idle over",
    idleDaysOption: "{days} days",
    idleThresholdAria: "Idle age threshold",
    loadingPreview: "Checking historical task storage…",
    unavailableNotice:
      "Connect the local helper service to preview and safely reclaim historical task storage.",
    errorLoad: "Could not refresh historical storage preview.",
    errorAction: "Could not complete historical cleanup. Please try again.",
    errorPolicy: "Could not save auto-cleanup preference.",

    // Receipt banner
    receiptTitle: "Historical cleanup complete",
    receiptTitlePartial:
      "Historical cleanup finished with protected items skipped",
    receiptDismiss: "Dismiss",
    receiptFreedCaches: "Freed {size} in temporary caches ({count} items)",
    receiptMovedToTrash: "Moved {count} items ({size}) to Trash",
    receiptMovedToQuarantine:
      "Moved {count} items ({size}) to 7-day safe recovery storage",
    receiptSkippedProtected:
      "Protected {count} items with unsaved changes or active locks",
    receiptUnlinkedHelpers: "Updated {count} assistant folder links",

    // Card 1: Temporary caches + opt-in auto-hygiene
    staleCachesTitle: "Historical task temporary caches",
    staleCachesDesc:
      "Empty task folders, clean temporary copies, and rebuildable dependency caches.",
    staleCachesCounts:
      "{empty} empty folders · {copies} clean temporary copies · {caches} dependency caches",
    staleCachesProtectedDirty: "{count} with unsaved changes protected",
    staleCachesEmpty: "No stale temporary caches over {days} days.",
    staleCachesCleanButton: "Clean caches ({size})",
    staleCachesCleanEmptyButton: "Remove empty folders ({count})",
    autoHygieneToggleLabel: "Auto-clean temporary caches idle over {days} days",
    autoHygieneToggleNote:
      "Only cleans rebuildable caches and empty folders — never automatically deletes your files or task deliverables.",
    autoHygieneLastRun: "Last auto-clean freed {size} ({count} items)",

    // Card 2: Historical task archives
    archivedTasksTitle: "Historical task archives",
    archivedTasksDesc:
      "Manually review idle completed tasks. Selected tasks move to Trash by default so you can restore them anytime.",
    archivedTasksEmpty: "No completed tasks idle over {days} days.",
    archivedSelectSuggested: "Select eligible",
    archivedClearSelection: "Clear",
    archivedIdleAge: "{days} days idle",
    archivedBadgeRunning: "Running · protected",
    archivedBadgeUnsaved: "Unsaved changes · protected",
    archivedBadgeGrace: "Recently active · protected",
    archivedBadgeLinked: "Linked in assistant folder",
    archivedSelectedCount: "{count} selected · {size}",
    archivedMoveToTrashButton: "Move to Trash",
    archivedDeletePermanentButton: "Delete permanently",

    // Card 3: Old workspace rebuildable caches
    contextViewsTitle: "Old workspace rebuildable caches",
    contextViewsDesc:
      "Manually trim rebuildable caches or migrated old workspace copies while keeping your conversation history intact.",
    contextViewsEmpty: "No old workspace caches idle over {days} days.",
    contextSelectSuggested: "Select suggested",
    contextBadgeRebuildable: "Rebuildable cache",
    contextBadgeMigrated: "Already migrated",
    contextBadgeUnmigrated: "Not migrated · select individually",
    contextBadgeBackup: "Previous backup · manual only",
    contextMoveToTrashButton: "Move to Trash",
    contextDeletePermanentButton: "Delete permanently",

    // Permanent delete confirmation modal
    confirmPermanentTitle: "Permanently delete selected items?",
    confirmPermanentBody:
      "You are about to permanently delete {count} selected items ({size}). Unlike moving to Trash, this cannot be undone.",
    confirmPermanentCancel: "Cancel",
    confirmPermanentConfirm: "Delete permanently",
  },
);
