import { defineMessages } from "@/i18n/messages";

export const impactMessages = defineMessages("localVaultImpact", {
  accept: "Save local revision",
  add: "Link a source",
  change: "Choose another file",
  changed: "Review needed",
  check: "Check again",
  cited: "Cited · {lines} · {version}",
  claim: "Select the conclusion to track",
  confirm: "Remove this citation and its local revision?",
  conflict:
    "The citation already exists or the content changed. Check again before saving.",
  defer: "Review later",
  deferred: "Set aside",
  denied: "Access unavailable. Check the signed-in account and vault mount.",
  edited:
    "The publication changed. Check the latest conclusion and link it again.",
  empty:
    "Link a conclusion to a paragraph in a mounted vault to check it later.",
  emptyAll:
    "Open a Wiki page, daily report or weekly report and choose Track sources to link its first citation.",
  entry: "Track sources",
  forget: "Stop tracking",
  latest: "Possible match · {lines} · {version}",
  local: "Local revision",
  lock: "Lock conclusion",
  locked: "This conclusion is locked. You can still review the evidence.",
  marker: "Cited file · {file}",
  missing: "The source file is missing. Check for a rename or deletion.",
  more: "More paragraphs",
  moved: "Text unchanged, now at {lines}",
  noText: "No paragraphs available.",
  noVault:
    "No indexed vault for this account. Mount a Markdown folder in Settings under Knowledge Vaults & Deep Links.",
  overview: "Check source updates",
  pickSource: "Choose a source from a mounted vault",
  pinned: "Human annotations protect this Wiki page. Revisions are read-only.",
  privacy:
    "Checks run on this computer. Only selected excerpts and revisions stay here until you remove them or sign out. Files, publications and shared copies stay unchanged.",
  quote: "Confirm the cited paragraph",
  resume: "Resume review",
  suggestion:
    "Suggested revision based on the new passage. Verify before saving.",
  summary: "{total} tracked · {count} to review",
  tooLarge: "This file exceeds the review limit. Select a shorter file.",
  track: "Save citation",
  unavailable:
    "Could not complete the check. Verify access and local storage, then try again.",
  unchanged: "Cited paragraph unchanged",
  undo: "Undo last revision",
  unlock: "Unlock conclusion",
  unresolved:
    "The paragraph may have been removed or rewritten. Check the file and link a new passage if needed.",
  wiki: "Wiki",
});
