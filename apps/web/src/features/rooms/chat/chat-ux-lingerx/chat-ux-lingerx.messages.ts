import { defineMessages } from "@/i18n/messages";

/**
 * Fork-only copy for Phase 2A-1 chat interaction polish:
 * quick thinking-effort switcher, streaming scroll preference, and composer
 * top-edge resize handle.
 */
export const chatUxMessages = defineMessages("chatUxLingerx", {
  // Quick thinking / reasoning effort switcher
  thinkingQuickTriggerAria: "Thinking depth: {effort}. Change thinking depth",
  thinkingQuickTriggerTooltip: "Thinking depth: {effort}",
  thinkingPopoverHeading: "Thinking depth",
  thinkingDefaultBadge: "Default",
  thinkingSaving: "Updating thinking depth…",
  thinkingSaveFailed: "Could not update thinking depth.",
  thinkingBusyHint: "Wait for this Agent to finish before changing depth.",
  thinkingOpenFullSettings: "All runtime settings…",

  // Streaming scroll preference
  streamingScrollSettingLabel: "Streaming reply scroll",
  streamingScrollSettingDescription:
    "Choose whether streaming replies pull to the bottom or keep your sent message at the top.",
  streamingScrollFollowBottom: "Follow bottom",
  streamingScrollStayAtPrompt: "Stay at prompt",

  // Composer top-edge resize handle
  resizeComposerAria: "Resize message input height",
  resizeComposerHint: "Drag to resize input height",
  resizeComposerResetHint:
    "Drag to resize input height · Double-click to restore auto height",

  // Browser preferences registry label
  browserPreferenceLabel: "Chat streaming scroll and input height",
});
