import { defineMessages } from "@/i18n/messages";

/** In-place Mid-flight Steer bar displayed above the composer while an Agent is working. */
export const midFlightSteerMessages = defineMessages("midFlightSteer", {
  regionLabel: "Mid-flight Steer",
  label: "Mid-flight Steer",
  presetConclusion: "Lead with conclusion",
  presetShorter: "Keep it shorter",
  presetPauseContext: "Pause to add context",
  customToggle: "Custom",
  customClose: "Hide custom steer",
  customLabel: "Steer {name} mid-flight",
  customPlaceholder: "Adjust {name} mid-flight…",
  customSend: "Steer",
  customSending: "Steering…",
  steeredBadge: "Steered",
  steerFailed: "Could not steer the active run. Try again.",
});
