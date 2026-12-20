import { defineMessages } from "@/i18n/messages";

/** Novice-friendly copy for Correction-to-Rule local memory governance. */
export const memoryGovernanceMessages = defineMessages("memoryGovernance", {
  cardTitle: {
    one: "Noticed you reminded this preference {count} time. Save it as a permanent rule?",
    other:
      "Noticed you reminded this preference {count} times. Save it as a permanent rule?",
  },
  cardHint:
    "Saves to your readable local Vault Mirror and creates an automatic Time Machine snapshot.",
  ruleInputLabel: "Permanent rule",
  ruleInputPlaceholder: "Edit the rule text before saving…",
  writeRuleAction: "Write rule",
  savePersonalOnlyAction: "Save to My Rules only",
  helperFullHint:
    "This helper already has {limit} permanent rules. Saving to My Rules will leave its instructions unchanged.",
  writingRuleAction: "Saving…",
  notNowAction: "Not now",
  evidenceToggleShow: {
    one: "See {count} matched reminder",
    other: "See {count} matched reminders",
  },
  evidenceToggleHide: "Hide matched reminders",
  savedSuccess:
    "Saved to permanent rules and local Vault Mirror, with a Time Machine snapshot.",
  savedPersonalOnly:
    "Saved to My Rules only. This helper's instructions are unchanged.",
  helperUpdateFailed:
    "Saved to My Rules. Could not update this helper's instructions.",
  rollbackAction: "Undo (Time Machine)",
  rollingBackAction: "Rolling back…",
  rolledBackSuccess: "Rolled back to the snapshot before this rule was added.",
  manageRulesLink: "Manage rules",
  openRecoveryLink: "Time Machine",
  dismissSavedAction: "Done",
  saveError: "Could not save this rule. Try again.",
  ruleLimitError:
    "You already have 20 saved rules. Edit or remove one in My Rules first.",
  rollbackError:
    "Could not roll back automatically. Open Time Machine to restore manually.",

  // Canonical suggested rule phrasings for recognized preference buckets
  bucketConciseReplies: "Keep replies concise and skip long walls of text.",
  bucketNoBullets: "Write in short natural paragraphs instead of bullet lists.",
  bucketLeadWithConclusion:
    "Lead with the direct conclusion first before giving details.",
  bucketConfirmBeforeExternal:
    "Never send or publish anything externally without my explicit confirmation.",
  bucketNoFabricateData:
    "Never fabricate numbers, facts, or sources; state clearly when uncertain.",
  bucketNoAiTone:
    "Write naturally without stiff AI filler phrases or robotic transitions.",
  bucketNoEmoji: "Avoid using emoji in replies.",
  bucketUseChinese: "Reply in Simplified Chinese unless asked otherwise.",
  bucketUseEnglish: "Reply in English unless asked otherwise.",
  bucketUseTable: "Present comparisons as a compact Markdown table.",
  bucketCiteSources:
    "Always cite the exact source when referencing notes or data.",
  bucketCasualTone:
    "Use a direct, casual tone instead of stiff formal wording.",
  bucketFormalTone: "Use a clear, formal professional tone.",
  bucketNoDeleteFiles:
    "Never delete or overwrite original files without approval.",
});
