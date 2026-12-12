import { defineMessages } from "@/i18n/messages";

/** Stealth /btw Side Cabin overlay and slash command messages. */
export const btwSideCabinMessages = defineMessages("btwSideCabin", {
  slashCommand: "/btw",
  slashTitle: "Side Cabin",
  slashDescription:
    "Ask privately without saving to memory or notifying this Room",
  slashHint: "Tip: type /btw followed by a quick question, or press {shortcut}",
  regionLabel: "/btw Side Cabin",
  title: "/btw Side Cabin",
  stealthLine: "Only visible to you · Not saved to memory · Muted",
  stealthBadge: "Stealth · No memory",
  effortOverrideBadge: "Effort · {effort}",
  closeAria: "Close /btw Side Cabin",
  newSessionAction: "Start fresh",
  targetAgentLabel: "Ask Agent",
  targetAgentFallback: "Another Me",
  emptyTitle: "Private side check",
  emptyDescription:
    "Ask a quick side question without interrupting the main chat. Messages stay private, muted, and out of memory.",
  inputLabel: "Ask privately in /btw Side Cabin",
  inputPlaceholder: "Ask something on the side…",
  sendAction: "Send",
  sendingAction: "Sending…",
  sendFailed: "Could not send message. Try again.",
  loadFailed: "Could not load /btw Side Cabin messages.",
  youAuthor: "You",
  waitingReply: "Waiting for reply…",
  sendToComposerAction: "Send to composer",
  insertedToComposerNotice: "Inserted into the main composer for review.",
  recapAndSteerAction: "Recap & Steer",
  recapReviewLabel: "Review summary before sending to the main chat",
  recapReviewPlaceholder: "Edit the takeaway to send to the main chat…",
  recapCancelAction: "Cancel",
  recapSubmitSteer: "Steer main chat",
  recapSubmitToComposer: "Insert into composer",
  recapSteeredNotice: "Steered the active run in the main chat.",
  recapQueuedNotice:
    "Active run could not be steered; queued in the main chat instead.",
  recapIdleDegradedNotice:
    "Main chat is idle; inserted into the main composer for review.",
  recapEmptyError: "Write a takeaway or send a message first.",
  recapFailed: "Could not send recap to the main chat. Try again.",
  useInDraftAction: "Use",
});
