import { defineMessages } from "@/i18n/messages";

export const assetMessages = defineMessages("skillAssetsRollback", {
  assets: "Additional files",
  history: "Version history",
  folder: "assets/",
  manage: "Manage files",
  view: "View files",
  hide: "Close",
  filename: "File name",
  example: "outline.md",
  add: "New text file",
  upload: "Add local files",
  empty: "Add templates, examples or images for this skill to use.",
  emptyReadOnly: "This skill has no additional files.",
  archiveTooLarge:
    "The complete ZIP must be 16 MiB or smaller. Remove or reduce files and try again.",
  formats:
    "Text, images and PDF. Use simple English file names without private keys or credentials.",
  unsafe:
    "Choose a unique, safe name. Use a supported file type and keep files under 8 MB.",
  unavailable: "Couldn’t load all files. Your original files are unchanged.",
  loading: "Loading files…",
  remove: "Remove {name}",
  edit: "Edit {name}",
  binary:
    "This file is kept as-is. Only UTF-8 text up to 256 KB can be edited here.",
  save: "Save files",
  saving: "Saving…",
  cancel: "Cancel",
  draft: "Unsaved changes",
  readOnly: "Only the owner can change these files.",
  intro:
    "Restoring creates a new version with the earlier instructions and files. You can return to any saved version later.",
  bound: "This will also update the assistant using this skill.",
  current: "Viewing",
  version: "Version {version}",
  restore: "Restore this version",
  restoring: "Restoring…",
  offline:
    "Version history is unavailable. Reconnect to restore. Any local copies below are still available.",
  failed:
    "Couldn’t confirm the restore. Check your connection and refresh the version list.",
  conflict:
    "The assistant’s skills changed. Reopen this skill before restoring.",
  retry: "Refresh",
  local: "Local copies",
  copyInfo:
    "This session keeps up to three recent copies of skills up to 2 MB each.",
  download: "Download copy",
  noHistory: "No earlier versions yet.",
  restored: "Restored as version {version}",
  details: "{count} files · {size}",
});
