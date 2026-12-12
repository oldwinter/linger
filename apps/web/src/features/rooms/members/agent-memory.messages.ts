import { defineMessages } from "@/i18n/messages";

/** Editable Agent memory, 90-day revision history, undo, and monthly work journal UI copy. */
export const agentMemoryMessages = defineMessages("agentMemory", {
  title: "Agent memory",
  subtitle:
    "Edit persistent memory directly. Revisions stay recoverable for 90 days.",
  subtabEditor: "Memory",
  subtabHistory: "History (90d)",
  subtabJournal: "Journal",
  loading: "Loading Agent memory...",
  loadError: "Could not load Agent memory.",
  forbidden:
    "Only this Agent's sponsor can view or edit its persistent memory.",
  retry: "Retry",
  revisionBadge: "v{revision}",
  summaryLabel: "Summary",
  summaryPlaceholder: "Short digest of key standing facts...",
  memoryLabel: "Memory Markdown",
  memoryPlaceholder: "Add durable facts, preferences, or standing decisions...",
  noteLabel: "Change note (optional)",
  notePlaceholder: "Why are you updating this memory?",
  previewDiffToggle: "Preview diff",
  hideDiffToggle: "Hide diff",
  diffEmpty: "No changes to preview.",
  diffStats: "+{added} / -{removed}",
  saveButton: "Save memory",
  savingButton: "Saving...",
  discardButton: "Discard",
  savedStatus: "Saved revision v{revision}.",
  saveConflict:
    "Memory was updated elsewhere while you were editing. Reload the latest version before saving.",
  reloadLatest: "Reload latest",
  saveError: "Could not save memory. Try again.",
  historyEmpty: "No memory revisions recorded in the last 90 days.",
  historyRetentionHint:
    "Revisions are retained for 90 days. Undo reverts only the lines changed by that revision and preserves newer edits.",
  undoButton: "Undo",
  undoingButton: "Undoing...",
  undoSuccess: "Undid revision v{revision}.",
  undoConflictsNotice:
    "Reverted safely while keeping {count} line(s) changed by newer edits:",
  undoError: "Could not undo this revision. Try again.",
  showChanges: "Show diff",
  hideChanges: "Hide diff",
  sourceRuntime: "Agent consolidation",
  sourceHuman: "Manual edit",
  sourceUndo: "Undo",
  sourceJournal: "Work journal",
  sourceImport: "Imported",
  sourceSalvage: "Status salvage",
  sourceForget: "Forgotten",
  journalEmpty: "No completed WorkItem journal entries yet.",
  journalHint:
    "Completed WorkItems append a deterministic entry to journal/YYYY-MM.md with zero LLM tokens.",
  journalMonthLabel: "journal/{month}.md",
  journalEntryCount: {
    one: "{count} entry",
    other: "{count} entries",
  },
});
