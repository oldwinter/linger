import { defineMessages } from "@/i18n/messages";

export const openKitchenHandoffMessages = defineMessages("openKitchenHandoff", {
  waitingElapsed: "Waiting · {elapsed}",
  takingOverElapsed: "Your turn · {elapsed}",
  addNoteToggle: "Add a quick note",
  handoffNoteAria: "Optional note for the assistant when handing back",
  handoffNotePlaceholder: "Optional: tell the assistant what you did…",
  handoffSubmitWithNote: "Hand back with note",
  handoffShortcutHint: "{shortcut} to hand back",
  handoffToastDone: "Handed control back to the assistant.",
  handoffToastDoneWithNote: "Handed back with your note.",
  handoffToastNoteFailed:
    "Control handed back, but your note could not be sent. You can reply in chat instead.",
  resumingTitle: "Handing control back",
  resumingBody: "Resuming from where you left off…",
  errorBadge: "Interrupted",
  errorTitle: "Live browsing paused unexpectedly",
  errorDefaultBody:
    "Something interrupted the private browser. Check status or dismiss this card.",
  errorRetryAction: "Check again",
  errorDismissAction: "Dismiss",
  takeoverCountBadge: {
    one: "1 handoff",
    other: "{count} handoffs",
  },
});
