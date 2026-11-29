import { defineMessages } from "@/i18n/messages";

/** Expandable live run plan and steer panel docked inside the status bar. */
export const liveRunCapsuleMessages = defineMessages("liveRunCapsule", {
  expandDetails: "Expand live run details",
  collapseDetails: "Collapse live run details",
  stepProgress: "{completed}/{total}",
  noPlanYet: "No step plan published yet.",
  steerLabel: "Steer or follow up with {name}",
  steerPlaceholder: "Guide {name} with a follow-up…",
  steerAction: "Steer",
  steerSending: "Sending…",
  steerSent: "Follow-up sent to {name}.",
  steerFailed: "Could not send follow-up. Try again.",
});
