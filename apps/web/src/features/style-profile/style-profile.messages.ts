import { defineMessages } from "@/i18n/messages";

/** Novice-friendly copy for 100% local personal writing style learning. */
export const styleProfileMessages = defineMessages("styleProfile", {
  // Entry cards (Personal Profile, Settings, Helper Settings)
  cardTitle: "Personal writing style",
  cardDescription:
    "Let LingerX learn your natural openings, rhythm, and words locally so writing helpers stop sounding like AI.",
  cardStatusReady: "style-profile.md saved locally",
  cardStatusEmpty: "Not learned yet",
  learnAction: "Learn my writing style",
  editAction: "Edit style-profile.md",
  localOnlyBadge: "100% on-device · 0 bytes sent externally",
  airgapReadyBadge: "Air-Gapped ready",

  // Helper Settings section
  helperSectionTitle: "Personal writing style",
  helperSectionHint:
    "Mount your local style-profile.md so this helper mirrors your voice and avoids AI filler.",
  helperMountedBadge: "Mounted",
  helperNotMountedBadge: "Not mounted",
  helperMountAction: "Mount style",
  helperUnmountAction: "Unmount",
  helperSyncLatestAction: "Sync latest",
  helperLearnFirstAction: "Learn my writing style",
  helperNoProfileHint:
    "Create style-profile.md locally first, then mount it on any writing or reply helper.",
  helperMountSuccess: "Mounted style-profile.md to this helper.",
  helperUnmountSuccess: "Unmounted style-profile.md from this helper.",
  helperActionFailed: "Could not update helper writing style. Try again.",

  // Studio Dialog
  studioTitle: "Learn my writing style",
  studioSubtitle:
    "Select only the local sources you authorize. Analysis runs completely on this device with zero cloud uploads.",
  sourcesHeading: "1. Choose authorized local sources",
  sourceVaultsLabel: "Mounted Obsidian Vaults",
  sourceVaultsHint:
    "Sample excerpts from selected local vaults on this computer.",
  sourceVaultsEmpty:
    "No mounted local vaults yet. You can still pick local Markdown notes or paste sent messages below.",
  sourceVaultSubpathPlaceholder: "Optional folder prefix (e.g. Writing/)",
  sourceVaultNotesCount: {
    one: "{count} note",
    other: "{count} notes",
  },
  sourceFilesLabel: "Local Markdown or text notes",
  sourceFilesHint:
    "Read directly in your browser without uploading files anywhere.",
  sourceFilesPickAction: "Choose local notes (.md / .txt)",
  sourceFilesSelected: {
    one: "{count} local file selected",
    other: "{count} local files selected",
  },
  sourceSentLabel: "Past sent messages or emails",
  sourceSentHint:
    "Paste 2–10 messages you actually wrote (separated by blank lines) or import .txt/.eml files.",
  sourceSentPlaceholder:
    "Paste a few short messages, updates, or emails you wrote…\n\nSeparate different messages with a blank line.",
  sourceSentImportAction: "Import .txt / .eml",
  analyzeAction: "Analyze locally & generate style-profile.md",
  analyzingAction: "Analyzing locally…",
  noSamplesWarning:
    "Authorize at least one local source or paste a couple of writing samples first.",
  analyzedSummary: {
    one: "Analyzed {count} local sample on-device (0 bytes uploaded).",
    other: "Analyzed {count} local samples on-device (0 bytes uploaded).",
  },

  // Markdown editor & persistence
  editorHeading: "2. Review & edit style-profile.md",
  editorHint:
    "Mirrored to profile/style-profile.md in your local Vault Mirror with automatic Time Machine backup.",
  editorPlaceholder:
    "Generate from local samples above, or write your style rules directly…",
  saveAction: "Save style-profile.md",
  savingAction: "Saving…",
  savedNotice: "Saved and mirrored to profile/style-profile.md.",
  saveSecretBlocked:
    "Potential credentials were detected. Remove sensitive keys before saving.",
  saveFailed: "Could not save style-profile.md. Try again.",
  viewInMirrorLink: "Open in Vault Mirror",

  // Helper mount checklist inside studio
  mountHeading: "3. Reuse on writing & reply helpers",
  mountHint:
    "Only helpers you explicitly enable will receive your writing style profile.",
  mountEmptyHelpers: "Create a helper first to mount your writing style.",
});
