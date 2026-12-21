import { defineMessages } from "@/i18n/messages";

/** Fork-only composer polish: quick thinking depth, streaming scroll preference, and resize handle. */
export const composerUxMessages = defineMessages("composerUx", {
  // Quick thinking depth popover.
  thinkingTitle: "Thinking depth",
  thinkingTriggerAria: "Thinking depth: {effort}",
  thinkingTriggerTooltip: "Thinking depth: {effort}. Click to switch.",
  thinkingListAria: "Choose thinking depth",
  thinkingDefaultBadge: "Default",
  thinkingSaving: "Saving…",
  thinkingBusyHint:
    "Wait for this reply to finish before changing thinking depth.",
  thinkingUpdateFailed: "Couldn't switch thinking depth. Restored to {effort}.",
  thinkingKeyboardHint: "↑↓ choose · Enter apply · Esc close",

  // Simple Mode natural labels (zero developer jargon).
  simpleEffortAuto: "Auto",
  simpleEffortOff: "Off",
  simpleEffortMinimal: "Instant",
  simpleEffortLow: "Quick",
  simpleEffortMedium: "Balanced",
  simpleEffortHigh: "Deep",
  simpleEffortExtraHigh: "Deeper",
  simpleEffortMaximum: "Maximum",
  simpleEffortUltra: "Ultra",
  simpleEffortPersistent: "Sustained",

  // Short plain descriptions for each thinking tier.
  effortDescAuto: "Adapts automatically to the question",
  effortDescOff: "Direct answer without extra deliberation",
  effortDescMinimal: "Fastest response for simple requests",
  effortDescLow: "Quick replies for everyday questions",
  effortDescMedium: "Balanced speed and thoroughness",
  effortDescHigh: "Thinks longer for complex work",
  effortDescExtraHigh: "Extended analysis for tough problems",
  effortDescMaximum: "Maximum depth for demanding tasks",
  effortDescUltra: "Deepest multi-step exploration",
  effortDescPersistent: "Sustained careful verification",

  // Streaming scroll preference control.
  scrollModeGroupLabel: "Reply scroll mode",
  scrollModeFollowBottom: "Follow bottom",
  scrollModeFollowBottomShort: "Follow",
  scrollModeFollowBottomDesc:
    "Automatically scroll to the newest lines as replies stream",
  scrollModeStayAtPrompt: "Stay at prompt",
  scrollModeStayAtPromptShort: "Top of reply",
  scrollModeStayAtPromptDesc:
    "Keep your question near the top so you can read long replies from the start",
  scrollModeCurrentBadge: "Current",
  scrollModeToggleAria:
    "Reply scroll mode: {current}. Click to switch to {next}.",
  scrollModeSwitchedToast: "Switched reply scroll to {mode}",

  // Draggable composer resize handle.
  resizeHandleAria: "Resize message input height",
  resizeHandleTooltip: "Drag to resize input height · Double-click to reset",
  resizeHandleValueAuto: "Auto height",
  resizeHandleValueCustom: "{height} px",
});
