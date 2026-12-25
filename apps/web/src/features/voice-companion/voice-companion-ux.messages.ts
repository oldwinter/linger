import { defineMessages } from "@/i18n/messages";

export const voiceCompanionUxMessages = defineMessages(
  "voiceCompanionUxLingerx",
  {
    audioPlaybackFailed:
      "Unable to play this chapter's audio. Retry audio or skip to another chapter.",
    bargeInMessagePrefix: "[Voice Briefing · {chapter}] {utterance}",
    briefingScriptOnlyNoticeSimple:
      "Local voice audio is not ready on your connected computer yet, so this briefing is shown as a transcript. Download a local voice model in Voice settings to play audio.",
    captureModeMicAndSystem: "mic + system audio",
    captureModeMicOnly: "mic only",
    captureModeSystemOnly: "system audio",
    copyMarkdownFailed:
      "Could not copy to clipboard. Check browser permissions and try again.",
    deleteProfileAria: "Delete {name}",
    generatedByLocalSimple: "On-device script",
    pinCardAria: "Pin {title} to notes",
    qualityMetaSimple: "{duration}s clip",
    retryAudioButton: "Retry audio",
    skipChapterButton: "Skip chapter",
    unpinCardAria: "Unpin {title} from notes",
  },
);
