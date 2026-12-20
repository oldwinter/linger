import { defineMessages } from "@/i18n/messages";

/**
 * Copy for 3-tier approval controls, 3-run graduated autonomy suggestions,
 * irreversible Ask-First boundary badges, and zero-egress local Auto-review
 * indicators on Room approval cards (Track T07).
 */
export const graduatedAutonomyMessages = defineMessages("graduatedAutonomy", {
  rememberRuleForType: "Remember rule for this type",
  allowOnceAction: "Allow once",
  denyAction: "Deny",
  localZeroEgressBadge: "Local Auto-review · 0 B egress",
  localModelEngineBadge: "Local model · 0 B egress",
  fallbackEngineBadge: "Local rules + injection guard",
  enterpriseLockedBadge: "Enterprise Policy Lock",
  irreversibleLockedBadge: "Irreversible · Ask First locked",
  boundaryOutboundSend: "Outbound send",
  boundaryDestructiveDelete: "Destructive delete",
  boundaryPaymentSpend: "Payment or spend",
  boundarySecurityPolicyMutation: "Security policy change",
  boundaryUnknown: "Protected action boundary",
  streakProgress: "Safe streak: {count}/{required}",
  strictApprovalBadge: "Strict approval · confirm each time",
  suggestAutoAllowPrompt:
    "This type of action has completed safely {count} times in a row. Upgrade it to automatic approval?",
  upgradeToAutoAllowAction: "Upgrade to auto-allow",
});
