import { defineMessages } from "@/i18n/messages";

export const chatDividersMessages = defineMessages("chatDividers", {
  noticeContextCompacted: "Context compacted",
  noticeContextCompactedRange: "{before} → {after} tokens",
  noticeContextCompactedBefore: "{before} tokens before",
  noticeContextCompactedAfter: "{after} tokens",
  noticeCompactionTriggerAuto: "Automatic",
  noticeCompactionTriggerPeriodic: "Scheduled",
  noticeCompactionTriggerManual: "Manual",
  noticeRuntimeScopeChat: "This chat only",
  noticeRuntimeScopeAgent: "Agent default",
  noticeRuntimeScopeComputer: "Computer default",
  noticeRuntimeScopeDeferred: "After run",
});
