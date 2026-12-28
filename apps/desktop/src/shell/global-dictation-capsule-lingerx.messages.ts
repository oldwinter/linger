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
    badgeLocalWithEngine: "Local ASR ({engine})",
    badgeCloudCompact: "Cloud",
    badgeCloudFull: "Cloud transcription",
    badgeCloudWithEngine: "Cloud transcription ({engine})",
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
    previewFallbackMemoryOnly: "Saved in memory. Click Copy to paste.",
    previewBlocked: "Dictation is currently paused.",
    noticeMeetingRecordingActive:
      "Global dictation is paused while a meeting recording is active.",
    noticeMeetingRecordingStarted:
      "Global dictation paused because a meeting recording started.",
    noticeShortcutConflict:
      "The configured global dictation shortcut conflicts with another binding.",
    noticeMicrophonePermissionMissing:
      "Grant Microphone permission in System Settings to use Global Dictation.",
    noticeNoAudioInputDevice:
      "No microphone detected. Connect or enable an audio input device in system sound settings and try again.",
    noticeAudioCaptureStartFailed: "Could not start microphone capture.",
    noticeAudioCaptureStopped: "Microphone audio capture stopped unexpectedly.",
    noticeAirgapCloudBlocked:
      "Air-Gap Mode blocks cloud dictation transcription.",
    noticeAsrUnavailable: "Speech transcription failed.",
    noticeAutoInjectDisabled:
      "Auto-insert is off. Copy your last dictation when ready.",
    noticeAccessibilityPermissionMissing:
      "Grant Accessibility permission in System Settings to insert text directly, or copy your last dictation.",
    noticeSecureTextField:
      "Password or secure input field detected. Text was not typed; copy your last dictation manually if needed.",
    noticeFocusLost:
      "Target window lost focus. Copy your last dictation from memory.",
    noticeNoEditableTarget:
      "No editable text field was detected. Copy your last dictation from memory.",
    noticeClipboardPreserveFailed:
      "Could not preserve your current clipboard contents. Copy your last dictation from memory.",
    noticeInjectionFailed:
      "Could not insert text into the active app. Copy your last dictation from memory.",
    noticeMaxDurationReached:
      "Dictation stopped automatically after the 5-minute limit.",
    noticeDictationCancelled: "Dictation cancelled.",
    noticeClipboardRestoreFailed:
      "Inserted text, but could not restore your previous clipboard contents.",
    noticeTestDictationFinished:
      "Test dictation finished. Copy your last dictation if needed.",
    noticeTestDictationMaxDuration:
      "Test dictation stopped automatically after the 5-minute limit.",
  },
);
