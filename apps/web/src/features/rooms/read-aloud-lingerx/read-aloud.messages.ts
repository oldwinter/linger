import { defineMessages } from "@/i18n/messages";

/**
 * Copy for single-reply Read Aloud actions, compact playback controls,
 * voice-source badges, and browser preferences. Strictly plain user language
 * with zero engineering jargon.
 */
export const readAloudMessages = defineMessages("readAloudLingerx", {
  // Entry actions (inline button, More menu, and right-click context menu).
  readAloudAction: "Read aloud",
  stopReadingAction: "Stop reading",

  // Playback control bar accessibility and controls.
  controlsRegionAria: "Read aloud controls",
  pauseAction: "Pause reading",
  resumeAction: "Resume reading",
  stopAction: "Stop reading",
  speedButtonAria: "Playback speed {rate}",
  speedButtonTitle: "Change playback speed ({rate})",
  jumpToMessageAction: "Jump to message",

  // Calm minimal status and voice source labels.
  preparingLabel: "Preparing\u2026",
  pausedLabel: "Paused",
  sourceLocalVoice: "Local voice",
  sourceSystemVoice: "System voice",

  // Restrained hint shown when degraded to offline system voice.
  systemFallbackHint: "Using system voice",
  configureLocalVoiceLink: "Set up local voice",

  // Gentle toasts for edge cases.
  nothingToReadToast: "This reply has no readable text.",
  unavailableToast:
    "Read aloud is unavailable on this device. You can set up a local voice in Voice settings.",
  playbackFailedToast: "Could not read this reply aloud right now.",

  // Browser preferences registration.
  browserPreferenceLabel: "Read aloud playback speed",
});
