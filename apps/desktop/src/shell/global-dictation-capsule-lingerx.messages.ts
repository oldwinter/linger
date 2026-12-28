// English source messages for the floating Global Dictation preview capsule
// window (`global-dictation-capsule-lingerx.html` and `capsule-host.ts`).
import { defineMessages } from "@linger/service-kit/messages";

export const globalDictationCapsuleMessages = defineMessages(
  "globalDictationCapsule",
  {
    pageTitle: "LingerX Dictation",
    capsuleRegionLabel: "Global dictation status",
    statusDefault: "Dictation",
    statusListening: "Listening",
    statusTesting: "Testing",
    statusTranscribing: "Transcribing",
    statusInjecting: "Inserting",
    statusFallbackMemoryOnly: "Saved in memory",
    statusBlocked: "Paused",
    badgeLocal: "Local ASR",
    badgeCloudCompact: "Cloud",
    badgeCloudFull: "Cloud transcription",
    expandAction: "Expand",
    collapseAction: "Collapse",
    expandAriaLabel: "Expand dictation preview",
    collapseAriaLabel: "Collapse dictation preview",
    copyAction: "Copy",
    copyAriaLabel: "Copy last dictation",
    cancelAction: "Esc",
    cancelAriaLabel: "Cancel dictation",
    previewAriaLabel: "Live dictation preview",
    previewEmpty: "Waiting for speech\u2026",
  },
);
