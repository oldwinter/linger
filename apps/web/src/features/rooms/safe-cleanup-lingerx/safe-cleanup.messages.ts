import { defineMessages } from "@/i18n/messages";

export const cleanupMessages = defineMessages("safeCleanup", {
  routineTitle: "Stop this automation?",
  inactiveTitle: "Delete this schedule?",
  keepOption: "Keep records (do not delete)",
  keepHint: "Keep the schedule, run history and conversation unchanged.",
  nothingIdle: "No idle side chats remain. Nothing was archived.",
  previewOne: "Archive {idle} idle side chat and keep {active} active",
  archivedOne: "Archived {count} side chat. Undo within 6 seconds.",
  restoredOne: "Restored {count} side chat",
  restoreFailedOne:
    "Could not restore {count} side chat. Reopen it from the archive.",
  retainOne: "Keep {count} side chat as an independent chat",
  archiveFailedOne: "Could not archive {count} side chat.",
  archiveFailed: "Could not archive {count} side chats.",
  pause: "Pause and keep all runs and conversations (recommended)",
  pauseHint: "You can restart this schedule at any time.",
  removeAction: "Delete schedule",
  pauseAction: "Pause automation",
  keep: "Keep records",
  remove: "Delete the schedule and keep all messages in the Room",
  removeHint: "The schedule and its run history will be permanently deleted.",
  removed: "Deleted {name}. Your conversation is still in the Room.",
  view: "View saved conversation",
  cleanup: "Archive idle side chats",
  preview: "Archive {idle} idle side chats and keep {active} active",
  protected:
    "The open tab, running tasks, unread messages, unresolved failures and unsent drafts are protected. You can reopen archived chats later.",
  archive: "Archive",
  archived: "Archived {count} side chats. Undo within 6 seconds.",
  partial: "Archived {count}. Could not archive {failed}.",
  restored: "Restored {count} side chats",
  restoreFailed:
    "Could not restore {count} side chats. Reopen them from the archive.",
  checking: "Checking side chat activity…",
  unavailable: "Could not check side chats. Try again when connected.",
  offline: "Reconnect to continue.",
  parentTitle: "Archive {name}?",
  retain: "Keep {count} side chats as independent chats",
  retainHint:
    "Each chat keeps its current members. Private cabins and message threads stay with this Room.",
  undoHint:
    "Undo restores only the parent Room. Independent chats will not be reattached.",
  inherit:
    "Side chats will be archived with the Room. Restoring the Room makes them available again.",
  parentArchived: "Archived {name}. Undo restores only the parent Room.",
});
