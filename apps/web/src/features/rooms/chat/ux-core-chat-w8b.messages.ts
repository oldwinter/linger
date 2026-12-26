import { defineMessages } from "@/i18n/messages";

export const uxCoreChatW8bMessages = defineMessages("uxCoreChatW8b", {
  // P1-7 FailureDiagnosticsPackage localization
  diagRunStoppedWithFailure: "Run stopped with failure",
  diagRunStatus: "Run {status}",
  diagActivityLabel: "{kind} \u00b7 {title}",
  diagActivityOutcome: "{label} {outcome}",
  diagActivityKindTool: "tool",
  diagActivityKindCommand: "command",
  diagActivityKindReview: "review",
  diagActivityKindInteraction: "interaction",
  diagOutcomeSucceeded: "succeeded",
  diagOutcomeFailed: "failed",
  diagOutcomeDeclined: "declined",
  diagOutcomeCancelled: "cancelled",
  diagOutputDelivered: "Output delivered",
  diagPlanStepsCount: "{count} plan steps",
  diagPlanUpdated: "Plan updated",
  diagUnknownFailureOrigin: "No recorded event proves where the failure began.",
  diagUnknownNoRequest: "No committed request or plan event was recorded.",
  diagUnknownNoToolOrApproval:
    "No committed tool or approval event was recorded.",
  diagUnknownUnfinishedOps: "{count} operation(s) have no committed outcome.",
  diagUnknownNoDelivery: "No committed delivery result was recorded.",
  diagNextStepOutcomeUnknown:
    "Inspect the affected files or external effects before retrying.",
  diagNextStepInterrupted:
    "Review the last committed operation, then resume with a narrower step.",
  diagNextStepEarliestFailure:
    "Address the earliest failed operation and retry only after checking its effects.",
  diagNextStepCollectEvidence:
    "Collect the missing runtime or delivery evidence before retrying.",
  diagEarliestFailureUnknown: "Unknown from recorded events",
  diagImpactUnfinishedOps: " \u00b7 {count} unfinished operation(s)",

  // P2-1a SideChatStrip target-scoped aria-labels (#2168)
  restoreArchivedSideChatTarget: "Restore {title}",
  renameSideChatTarget: "Rename {title}",
  recapSideChatTarget: "Recap {title}",
  restoreSideChatTarget: "Restore {title}",
  archiveSideChatTarget: "Archive {title}",

  // P2-4 PinnedMessagesControl target-scoped aria-labels (#2168)
  goToPinnedMessageTarget: "Go to message: {preview}",
  unpinMessageTarget: "Unpin: {preview}",

  // P2-5 Voice Call & Meeting Notes resilience & localization
  copyTranscriptFailed: "Could not copy transcript. Try again.",
  quickNotesLivePageFailed:
    "Could not create Live Page right now. Full meeting notes remain available below.",
  voiceCallAssistantFallback: "Another Me",
});
