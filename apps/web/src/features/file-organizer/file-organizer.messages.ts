import { defineMessages } from "@/i18n/messages";

export const organizerMessages = defineMessages("fileOrganizer", {
  title: "Organize local files",
  subtitle: "Preview moves and renames, or undo a previous batch",
  scope:
    "Choose one folder. Only files at the top level are checked locally. Nothing moves until you confirm.",
  pick: "Choose folder",
  again: "Choose another folder",
  hint: "Choose the same folder again to resume or undo a batch. No lasting folder access is granted.",
  empty: "No eligible files in this folder.",
  skipped:
    "Skipped {count} entries. Folders, hidden files, links and unreadable files are left alone. Each batch covers up to 100 files and 512 MiB.",
  Images: "Images",
  Documents: "Documents",
  Media: "Audio and video",
  Archives: "Archives",
  Other: "Other files",
  folder: "Subfolder",
  prefix: "Filename prefix",
  tidy: "Replace spaces with hyphens",
  include: "Include {group} ({count})",
  preview: "Refresh preview",
  save: "Save rules",
  saved:
    "Group rules saved on this computer. Individual exclusions apply only to this batch.",
  dirty: "Refresh the preview to check your changes before moving files.",
  move: "Review moves ({count})",
  conflict: "Resolve or exclude the marked files and refresh the preview.",
  history: "Batch history",
  resume: "Resume",
  undo: "Undo batch",
  retry: "Retry undo",
  progress: "{moved} in subfolders · {restored} restored · {pending} not moved",
  next: "Older batches",
  previous: "Newer batches",
  pending: "Not moved",
  moving: "Check location",
  moved: "Moved",
  restoring: "Check original",
  restored: "Restored",
  excluded: "Excluded",
  invalid:
    "Use a short, plain name without path separators or reserved characters.",
  changed:
    "A file or folder has changed. Check the batch history and preview again.",
  occupied: "Destination unavailable. Existing files are never overwritten.",
  failed:
    "Couldn’t complete this step. Check folder permissions and open the same folder again.",
  denied:
    "Choose an unprotected folder while signed in as this computer’s owner.",
  busy: "Another operation is in progress.",
  stopped: "Stopped. Choose the same folder to review progress and resume.",
  working: "Checking files locally…",
  applying: "Recording each move…",
  stop: "Stop",
  partial:
    "Some files were left in place. Check the marked entries before trying again.",
});
