import { defineMessages } from "@/i18n/messages";

export const voiceCallMessages = defineMessages("voiceCallExperience", {
  // Slim build on-demand Voice Pack install guide
  slimWaveformHint: "Install local Voice Pack to start hands-free voice chat",
  packDialogTitle: "Install Local Voice Pack",
  packDialogSubtitle:
    "This Slim build keeps local speech and read-aloud models out of the base app. Download the verified pack once to talk hands-free fully offline.",
  packPreviewLoading: "Checking pack size and cryptographic checksum…",
  packPlanDetails: "Package size: {size} · Verified SHA-256 before extraction",
  packLocalGuarantee:
    "100% local runtime after installation · works in Air-Gapped / Airplane Mode.",
  packInstallButton: "Install Local Voice Pack",
  packInstallingButton: "Installing…",
  packCancelButton: "Cancel download",
  packStateDownloading: "Downloading Voice Pack…",
  packStateVerifying: "Verifying SHA-256 checksum…",
  packStateExtracting: "Extracting local voice runtime…",
  packStateInstalled: "Voice Pack installed. Ready for hands-free voice chat.",
  packStartCallNow: "Start voice call",
  packUnavailableFallback:
    "Automatic download is unavailable in this environment. Open Voice Settings or Core Modules to configure speech.",
  packOpenVoiceSettings: "Open Voice Settings",
  packOpenCoreModules: "Core Modules",

  // Persistent topbar/shell In Call capsule
  capsuleRegionLabel: "Active voice call",
  capsuleInCall: "In call",
  capsuleInCallWith: "In call · {name}",
  capsuleReturnToCall: "Return to call",
  capsuleAudioSettings: "Voice speed and tone",
  capsuleHangUp: "Hang up voice call",
  capsuleMute: "Mute voice call",
  capsuleUnmute: "Unmute voice call",

  // Inline Speed & Voice Tone popover
  audioPopoverTitle: "Voice & speed",
  audioSpeedLabel: "Speaking speed",
  audioVoiceLabel: "Voice tone",
  audioVoiceDefault: "Default local voice",
  audioVoiceSystemGroup: "System voices",
  audioOpenFullSettings: "All voice settings",
  audioSaving: "Saving…",
  audioSaveError: "Could not save voice setting",

  // Post-call expandable Voice Call Summary Card
  recapCardRegion: "Voice call summary",
  recapTitle: "Voice call summary",
  recapSubtitle: "{assistant} · {duration} · {turns} turns",
  recapDurationShort: "{duration}",
  recapExpand: "Expand call summary",
  recapCollapse: "Collapse call summary",
  recapActionItemsTitle: "Action items ({count})",
  recapNoActionItems: "No structured action items detected in this call.",
  recapFollowUpItem: "Follow up",
  recapFollowUpAll: "Follow up in chat",
  recapTranscriptTitle: "Full transcript ({count})",
  recapShowTranscript: "Show transcript",
  recapHideTranscript: "Hide transcript",
  recapCopyTranscript: "Copy transcript",
  recapCopied: "Copied",
  recapSaveLivePage: "Save as Live Page",
  recapSavingLivePage: "Saving…",
  recapLivePageSaved: "Live Page saved",
  recapOpenLivePage: "Open Live Page",
  recapDismiss: "Dismiss call summary",
  recapSpeakerYou: "You",
  recapFollowUpPromptPrefix: "Following up on our voice call action item: ",
  recapFollowUpCallPrompt:
    "Let's follow up on our {duration} voice call. Here are the key points:\n{summary}",
  livePageTitleWithAssistant: "Voice Call with {assistant}",
  livePageMetaSummary: "{duration} · {turns} turns · {stamp}",
  livePageActionItemsHeading: "Action Items",
  livePageNoActionItems: "No structured action items captured.",
  livePageFullTranscriptHeading: "Full Transcript",
});
