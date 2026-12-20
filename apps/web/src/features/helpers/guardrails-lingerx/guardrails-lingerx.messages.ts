import { defineMessages } from "@/i18n/messages";

export const guardrailsLingerxMessages = defineMessages("guardrailsLingerx", {
  pillAria: "Active guardrails and rules for {name}",
  pillSimpleSummary: {
    one: "1 active guardrail",
    other: "{count} active guardrails",
  },
  pillExpertNever: {
    one: "1 redline",
    other: "{count} redlines",
  },
  pillExpertRules: {
    one: "1 rule",
    other: "{count} rules",
  },
  pillExpertStyleMounted: "Style active",
  pillAddEntry: "Add guardrail",
  popoverTitle: "Active guardrails",
  popoverAria: "Active guardrails details",
  popoverSubtitle: "Applied automatically to every reply in this chat",
  closePopoverAria: "Close active guardrails",
  sectionNeverTitle: "Hard redlines",
  sectionNeverEmpty: "No hard redlines set for this Agent yet.",
  sectionRulesTitle: "Permanent rules",
  sectionRulesEmpty: "No permanent rules active yet.",
  sectionStyleTitle: "Writing style",
  styleMountedStatus: "Mounted on this Agent",
  styleNotMountedStatus: "Not mounted",
  sourceAgentBadge: "This Agent",
  sourceGlobalBadge: "All chats",
  addRedlineAction: "Add redline",
  addRedlinePlaceholder:
    "For example: Never send emails without my confirmation\u2026",
  addRedlineInputAria: "New hard redline",
  saveRedlineAction: "Save",
  cancelAction: "Cancel",
  removeActionAria: "Remove {text}",
  confirmRemoveAction: "Remove",
  readOnlyNotice: "Only the Agent owner can edit these guardrails.",
  limitReachedHint:
    "Reached the {limit}-item limit. Remove one before adding another.",
  duplicateHint: "This guardrail is already active.",
  conflictRefreshedError:
    "Guardrails changed elsewhere. Refreshed the latest list\u2014try again.",
  mutationFailedError: "Could not update guardrails. Try again.",
  toastRedlineSaved: "Hard redline saved.",
  toastRedlineRemoved: "Hard redline removed.",
  toastRuleRemoved: "Permanent rule removed. You can restore it in Recovery.",
  manageAllRulesLink: "Manage all rules",
  openRecoveryLink: "Time Machine",
  loadingDetails: "Loading guardrails\u2026",
});
