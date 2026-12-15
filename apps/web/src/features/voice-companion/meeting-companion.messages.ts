import { defineMessages } from "@/i18n/messages";

export const meetingCompanionMessages = defineMessages("meetingCompanion", {
  // Silent local capture & audio source controls
  noBotBadge: "Silent local listen · No bot joins your call",
  noBotDetail:
    "Captures local audio directly on this computer — zero third-party bots in Zoom, Teams, Tencent Meeting, or Feishu.",
  audioSourceLabel: "Audio source",
  sourceMicOnly: "Mic only",
  sourceMicAndSystem: "Mic + System",
  sourceSystemOnly: "System audio",
  sourceSystemActive: "System audio active",
  sourceAppliesNextCapture:
    "Applies to the active or next local meeting listen session.",

  // Collapsible live transcript & speaking points inside Coach view
  liveTranscriptHeading: "Live transcript ({count})",
  liveTranscriptEmpty:
    "Spoken lines will stream here locally as the meeting progresses.",
  showTranscript: "Show transcript",
  hideTranscript: "Hide transcript",
  speakingPointsHeading: "Speaking cues",
  speakingPointsEmpty:
    "Key figures, glosses, and suggested follow-up questions appear here live.",

  // Post-meeting wrap-up & Live Page generation
  generateRecapButton: "Generate minutes & action card",
  generatingRecap: "Generating minutes…",
  recapGeneratedToast: "Structured meeting minutes ready",
  recapRegionLabel: "Structured meeting minutes",
  recapTitleFallback: "Local Meeting Minutes",
  recapSubtitle: "{duration} · {participants} participants · {actions} actions",
  recapKeyPointsHeading: "Key points",
  recapRisksHeading: "Decisions & follow-up questions",
  recapActionItemsHeading: "Action items ({count})",
  recapNoActionItems: "No action items recorded yet.",
  recapFollowUpAction: "Follow up",
  recapFollowUpInChat: "Send recap to Another Me",
  recapCopyMarkdown: "Copy Markdown",
  recapCopied: "Copied",
  recapCreateLivePage: "Create Live Page",
  recapCreatingLivePage: "Creating Live Page…",
  recapOpenLivePage: "Open Live Page",
  recapDownloadLivePage: "Download Live Page",
  recapDismiss: "Dismiss meeting minutes card",
  recapExpand: "Expand meeting minutes",
  recapCollapse: "Collapse meeting minutes",
  recapFollowUpPromptPrefix: "Meeting follow-up action: ",
  recapSummaryChatPrompt:
    "Here is our structured meeting recap ({title}):\n{summary}\nLet's review the next actions.",
  quickNotesCreateLivePage: "Create Live Page",
  quickNotesLivePageReady: "Open Live Page",
  livePageTitleWithStamp: "Meeting Minutes · {stamp}",
  livePageSpeakerFallback: "Speaker",
  livePageDateLabel: "Date",
  livePageDurationLabel: "Duration",
  livePageCaptureLabel: "Capture",
  livePageCaptureDetail: "Local silent listen ({mode}, no meeting bot)",
  livePageParticipantsLabel: "Participants",
  livePageKeyPointsHeading: "Key Points",
  livePageNoKeyPoints: "No key points recorded.",
  livePageDecisionsRisksHeading: "Decisions & Risks",
  livePageDecisionsFollowUpsHeading: "Decisions & Follow-Up Questions",
  livePageNoRisks: "No open risks or questions recorded.",
  livePageFollowUpLabel: "Follow-up: {question}",
  livePageActionItemsHeading: "Action Items",
  livePageNoActions: "No action items recorded.",
  livePageReviewTranscriptAction: "Review transcript and assign follow-ups",
  livePageTranscriptHeading: "Transcript",
  livePageFullTranscriptSummary: "Full Transcript ({count} lines)",
  livePageSourceMicAndSystem: "Mic + System Audio · No Bot",
  livePageSourceSystemOnly: "System Audio · No Bot",
  livePageSourceMicOnly: "Local Microphone · No Bot",
});
