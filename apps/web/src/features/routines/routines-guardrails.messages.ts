import { defineMessages } from "@/i18n/messages";

export const routinesGuardrailsMessages = defineMessages("routinesGuardrails", {
  // Approval pause-aware timeout copy
  waitingApprovalNoTimeout:
    "Time spent waiting for your confirmation does not count toward the timeout.",
  skippedPendingApprovalBadge: "Waiting for approval",
  skippedPendingApprovalSummary:
    "The previous run is still waiting for your confirmation, so this trigger was skipped to avoid duplicates. Time spent waiting for your confirmation does not count toward the timeout.",

  // Quota guard honest telemetry copy
  quotaGuardBadge: "Paused for quota",
  quotaGuardDetailWithReset:
    "Current usage reached {used}% (protection threshold {threshold}%). Paused automatically and will resume after quota resets at {reset}.",
  quotaGuardDetailNoReset:
    "Current usage reached {used}% (protection threshold {threshold}%). Deferred this run to protect your remaining quota.",
  quotaGuardDetailFallback:
    "Paused automatically to protect remaining quota. It will resume automatically once quota resets.",
  quotaGuardDialogNote:
    "Built-in 90% quota protection: scheduled automations pause automatically until reset for accounts that report live usage percentage. Local models and accounts without live telemetry are unaffected.",

  // Ineligible target picker copy
  unavailableSectionTitle: "Unavailable conversations ({count})",
  unavailableSectionHint:
    "None of your conversations can accept a new automation right now. Review the reasons below.",
  reasonRoomArchived:
    "Archived — restore this conversation to schedule automations.",
  reasonAgentArchived:
    "Assistant archived — restore this assistant to run automations.",
  reasonAgentInactive:
    "Assistant disabled — re-enable it to receive automations.",
  reasonLeftRoom:
    "You left this conversation — rejoin to schedule automations.",
  reasonThreadRoom:
    "This is a sub-conversation — create it in the main conversation and choose “Run in a new thread”.",
});
