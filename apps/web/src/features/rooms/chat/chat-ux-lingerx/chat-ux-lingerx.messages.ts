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
  thinkingEffortSliderAria: "Thinking depth slider",
  thinkingDefaultBadge: "Default",
  thinkingSaving: "Updating thinking depth…",
  thinkingSaveFailed: "Could not update thinking depth.",
  thinkingUpdateFailedRestored:
    "Could not update thinking depth. Restored to {effort}.",
  thinkingBusyHint: "Wait for this Agent to finish before changing depth.",
  thinkingWorkspaceGrantInvalidHint:
    "Workspace access expired or changed. Re-authorize in full settings before changing thinking depth.",
  thinkingOpenFullSettings: "All runtime settings…",
  effortShortExtraHigh: "XHigh",
  effortShortDefault: "Default",
  readonlyRuntimeSummaryAria: "{runtime} · {model}",
  readonlyRuntimeSummaryWithEffortAria:
    "{runtime} · {model} · Thinking depth: {effort}",
  readonlyRuntimeSummaryHint: "Managed by this Agent's creator",

  // Streaming scroll preference
  streamingScrollSettingLabel: "Streaming reply scroll",
  streamingScrollSettingDescription:
    "Choose whether streaming replies pull to the bottom or keep your sent message at the top.",
  streamingScrollFollowBottom: "Follow bottom",
  streamingScrollStayAtPrompt: "Stay at prompt",
  streamingScrollFollowBottomShort: "Follow",
  streamingScrollStayAtPromptShort: "Stay at top",
  streamingScrollToggleAria:
    "Streaming reply scroll: {current}. Click to switch to {next}.",
  streamingScrollToggleTooltip:
    "Streaming reply scroll: {current} (click to switch to {next})",
  streamingScrollSwitchedToast: "Switched streaming reply scroll to {mode}.",

  // Composer top-edge resize handle
  resizeComposerAria: "Resize message input height",
  resizeComposerHint: "Drag to resize input height",
  resizeComposerResetHint:
    "Drag to resize input height · Double-click to restore auto height",

  // Browser preferences registry label
  browserPreferenceLabel: "Chat streaming scroll and input height",
});
