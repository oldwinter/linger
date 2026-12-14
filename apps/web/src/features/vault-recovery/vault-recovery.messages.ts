import { defineMessages } from "@/i18n/messages";

export const vaultRecoveryMessages = defineMessages("vaultRecovery", {
  pageTitle: "Local Mirror & Time Machine",
  pageSubtitle:
    "Plain Markdown and YAML files you own, plus automatic snapshots you can restore in one click.",
  securityBadge: "Zero credentials on disk",
  webReadOnlyNotice:
    "Connected via browser. Inspect your mirrored files here or download a redacted ZIP archive.",
  openInFinder: "Open in Finder",
  openInExplorer: "Open in Explorer",
  openFolder: "Open Local Folder",
  openInObsidian: "Open in Obsidian",
  copyPath: "Copy Path",
  pathCopied: "Folder path copied to clipboard.",
  downloadZip: "Download Mirror (.zip)",
  syncNow: "Sync Now",
  syncing: "Syncing...",
  saveBackup: "Save Backup Now",
  savingBackup: "Saving...",
  tabMirror: "Local Mirror",
  tabSnapshots: "Time Machine",
  statFiles: {
    one: "{count} mirrored file",
    other: "{count} mirrored files",
  },
  statSnapshots: {
    one: "{count} snapshot",
    other: "{count} snapshots",
  },
  statPendingEdits: {
    one: "{count} external edit waiting",
    other: "{count} external edits waiting",
  },
  statNoPendingEdits: "All files in sync",
  statLastSynced: "Last synced {time}",
  statNeverSynced: "Not synced to disk yet",
  agentFilterBanner: "Filtered to one Helper",
  clearAgentFilter: "Show all workspace files",

  // Mirror browser
  mirrorGroupProfile: "Profile & Rules",
  mirrorGroupAgents: "Helpers & Agents",
  mirrorShowAdvancedFiles: {
    one: "Show {count} advanced config file",
    other: "Show {count} advanced config files",
  },
  mirrorHideAdvancedFiles: "Hide advanced config files",
  simpleLabelProfile: "My Profile",
  simpleLabelRules: "My Rules",
  simpleLabelSoul: "Instructions (SOUL.md)",
  simpleLabelMemory: "Working Memory",
  simpleLabelJournal: "Journal · {period}",
  mirrorSearchPlaceholder: "Filter files...",
  mirrorEmpty:
    "No mirrored files yet. Click Sync Now to write your readable mirror.",
  mirrorSelectPrompt:
    "Choose a file on the left to inspect its contents or review local changes.",
  mirrorFileLoadFailed: "Could not load mirrored file.",
  statusSynced: "Synced",
  statusLocalModified: "Edited locally",
  statusConflict: "Conflict",
  statusReadOnlyModified: "Read-only modified",
  statusRedactedReadonly: "Redacted",
  statusOrphaned: "Orphaned edit",
  statusMissing: "Not on disk",
  revealInFolder: "Reveal in Folder",
  editableBadge: "Editable externally",
  readOnlyBadge: "Read-only",
  redactedNotice:
    "Sensitive tokens were automatically masked in this mirrored copy. To protect your credentials, direct apply-back is locked for this file.",
  externalEditBannerTitle: "External edits detected on disk",
  externalEditBannerBody:
    "LingerX kept your local edits untouched. Review the diff below and apply them back whenever you are ready.",
  conflictBannerTitle: "Both local disk and LingerX changed",
  conflictBannerBody:
    "This file changed in LingerX after your last mirror sync. Applying will replace the newer version after saving a safety snapshot.",
  orphanedBannerTitle: "Orphaned local edit preserved on disk",
  orphanedBannerBody:
    "The original Helper or asset was removed in LingerX, so your local file was preserved untouched. Review it below or discard the leftover file.",
  secretBlockedTitle: "Apply blocked by secret scanner",
  secretBlockedBody:
    "Potential credentials or redaction placeholders were found in your local file. Remove them before applying back.",
  applyLocalChanges: "Apply Local Changes",
  applyForceChanges: "Save Safety Snapshot & Overwrite",
  discardLocalChanges: "Discard Local Edit",
  discardOrphanedFile: "Discard Leftover File",
  applySuccess: "Local edits applied. Safety snapshot saved.",
  discardSuccess: "Local file restored to current LingerX state.",
  syncSuccess: "Mirror synced: {written} updated, {unchanged} unchanged.",
  desktopActionFailed: "Could not open the local path: {detail}",

  // Expert settings panel
  expertPolicyTitle: "Sync & Retention Policy",
  expertAutoSync: "Auto-sync mirror on changes",
  expertDebounceLabel: "Coalesce debounce (ms)",
  expertRetentionDaysLabel: "Keep snapshots (days)",
  expertMaxSnapshotsLabel: "Max snapshots",
  expertMaxSizeLabel: "Storage cap (MiB)",
  expertSavePolicy: "Save Policy",
  expertPolicySaved: "Mirror and Time Machine policy updated.",
  expertMetadataDigest: "Authority SHA-256",
  expertMetadataRevision: "Revision",

  // Diff viewer
  diffAddedRemoved: "+{added} / -{removed} lines",
  diffNoChanges: "No text differences.",
  diffTruncatedNotice: "Diff preview truncated for a large file.",
  diffLabelAuthority: "Current in LingerX",
  diffLabelLocalDisk: "Local Disk Edit",
  diffLabelSnapshot: "Snapshot Target",

  // Time Machine timeline
  timelineEmpty:
    "No snapshots yet. LingerX automatically captures one before you edit a Helper, memory, profile, or rule.",
  timelineSelectPrompt:
    "Select a snapshot to compare changes and restore with one click.",
  snapshotCreateTitle: "Save Manual Backup",
  snapshotCreateDescription:
    "Capture a point-in-time backup of your Helpers, working memory, profile, and rules.",
  snapshotNoteLabel: "Backup note (optional)",
  snapshotNotePlaceholder: "e.g., Before rewriting Release Writer instructions",
  snapshotCreateConfirm: "Create Backup",
  snapshotCreated: "Manual backup saved.",
  snapshotPinned: "Pinned",
  snapshotPinAction: "Pin snapshot",
  snapshotUnpinAction: "Unpin snapshot",
  snapshotDeleteAction: "Delete snapshot",
  snapshotDeleteTitle: "Delete this snapshot?",
  snapshotDeleteDescription:
    "This removes the snapshot manifest and reclaims unused recovery blobs. Other snapshots stay intact.",
  snapshotDeleteConfirm: "Delete Snapshot",
  snapshotDeleted: "Snapshot deleted.",
  snapshotRestoreAction: "Restore This Snapshot",
  snapshotRestoreTitle: "Restore workspace to this snapshot?",
  snapshotRestoreDescription:
    "A safety snapshot of your current state is saved automatically first, so even this restore can be undone in one click.",
  snapshotRestoreConfirm: "Restore Now",
  snapshotRestoreSuccess: {
    one: "Restored {count} asset and refreshed local mirror.",
    other: "Restored {count} assets and refreshed local mirror.",
  },
  snapshotAutoTitlePreRollback: "Safety snapshot before restoring {id}",
  snapshotAutoTitleWithAgent: "{trigger} · {agent}",
  loadMoreSnapshots: "Load more snapshots",
  loadingMoreSnapshots: "Loading more...",
  undoRollbackBanner:
    "Rollback complete. Changed your mind? Undo this rollback in one click.",
  undoRollbackAction: "Undo This Rollback",
  undoRollbackSuccess: "Rollback undone — returned to your previous state.",
  triggerAll: "All triggers",
  triggerManual: "Manual Backup",
  triggerPreSoulEdit: "Before SOUL Edit",
  triggerPreMemoryEdit: "Before Memory Edit",
  triggerPreProfileEdit: "Before Profile Edit",
  triggerPreRulesEdit: "Before Rules Edit",
  triggerPreRoutinesEdit: "Before Automation Edit",
  triggerPreMcpEdit: "Before MCP Edit",
  triggerPreLookAroundEdit: "Before Look Around Edit",
  triggerPreSkillChange: "Before Skill Change",
  triggerPreAgentImport: "Before Agent Import",
  triggerPreAgentArchive: "Before Archive",
  triggerPreAgentDelete: "Before Delete",
  triggerPreMirrorApply: "Before Apply Local Edit",
  triggerPreRollback: "Safety Pre-Rollback",
  triggerNightlyDreaming: "Nightly Dreaming",
  snapshotAssetsCount: {
    one: "{count} asset",
    other: "{count} assets",
  },
  snapshotDiffLoading: "Computing line-level diff...",
  snapshotDiffLoadFailed: "Could not load snapshot diff.",
  snapshotDiffFilesChanged: {
    one: "{count} file differs from current state",
    other: "{count} files differ from current state",
  },
  snapshotIdenticalToCurrent:
    "This snapshot already matches your current state.",
  snapshotSkippedNote: {
    one: "{count} read-only item kept unchanged.",
    other: "{count} read-only items kept unchanged.",
  },
  cancel: "Cancel",
});
