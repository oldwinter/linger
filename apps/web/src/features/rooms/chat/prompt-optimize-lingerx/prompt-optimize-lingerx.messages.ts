// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
import { defineMessages } from "@/i18n/messages";

/**
 * Fork-only copy for Alma A3 (Item 700):
 * One-click composer prompt refinement with verbatim reference protection.
 */
export const promptOptimizeMessages = defineMessages("promptOptimizeLingerx", {
  optimizeLabel: "Refine wording",
  optimizeTitle: "Polish your draft wording",
  optimizingCancelLabel: "Cancel refining",
  optimizingCancelShort: "Cancel",
  optimizingCancelTitle: "Refining... click to cancel",
  undoLabel: "Undo polish",
  undoTitle: "Restore original draft",
  localModelRequiredToast:
    "Load a local model first to refine prompts in Offline Mode.",
  privacyLocalModelRequiredToast:
    "This chat stays on local models. Load a local model first to refine prompts.",
  promptTooLongToast: "Draft exceeds the {limit}-character refinement limit.",
  failedToast: "Could not refine right now. Your draft was kept unchanged.",
  noChangesToast: "Your wording already looks clear.",
  statusRefining: "Refining wording...",
  statusRefined: "Wording refined. Click Undo polish to restore the original.",
  statusRestored: "Original draft restored.",
  statusCanceled: "Refining canceled.",
});
