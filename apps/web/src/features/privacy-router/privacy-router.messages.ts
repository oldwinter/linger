import { defineMessages } from "@/i18n/messages";

export const privacyRouterStrings = defineMessages("privacyRouter", {
  pageTitle: "Privacy Airlock & Hybrid Router",
  pageDescription:
    "Keep sensitive context in volatile local RAM and route every LingerX workload between local and cloud models.",
  refreshAction: "Refresh",
  tabRouting: "Hybrid routing",
  tabPrivacy: "Privacy airlock",
  tabPrivacyPending: "Privacy airlock ({count})",
  loading: "Loading privacy router telemetry",
  loadErrorTitle: "Unable to load privacy router telemetry.",
  retryAction: "Try again",
  noComputerTitle: "No local computer connected",
  noComputerDescription:
    "Connect a local computer in Settings → Computers to inspect its Privacy Airlock and hybrid routing controls.",
  openComputersAction: "Open Computers",
  openAirlockTabAria: "Open Privacy Airlock settings",
  computersLoadError: "Unable to load local computers.",

  // Privacy Shield Popover
  shieldBadgeLabel: "Privacy Shield",
  shieldActiveCount: {
    one: "{count} masked",
    other: "{count} masked",
  },
  shieldPendingCount: {
    one: "{count} pending",
    other: "{count} pending",
  },
  shieldClean: "Clean",
  shieldPopoverTitle: "Session Privacy Shield",
  shieldVolatileNotice:
    "Raw secrets stay strictly in volatile local RAM and are never logged or written to disk.",
  shieldNoEntities: "No sensitive entities masked in this session yet.",
  shieldMaskedSummary: "{masked} masked · {rehydrated} restored",
  shieldPurgeVault: "Purge session vault",
  shieldPurgingVault: "Purging...",
  shieldPurgeConfirmTitle: "Purge session vault?",
  shieldPurgeConfirmDescription:
    "This clears all masked entity mappings stored in volatile RAM for this session. Existing placeholders in this session can no longer be restored to their original values.",
  shieldPurgeConfirmAction: "Purge vault",
  shieldPolicyModeLabel: "3-tier airlock policy",
  shieldPolicyModeAria: "Select privacy airlock policy mode",
  policyModeStandard: "Standard (Pseudonymize PII, block private keys)",
  policyModeStrict: "Strict (Block high-risk credentials & keys)",
  policyModePermissive: "Permissive (Pseudonymize all findings)",
  policyModeOff: "Off (Allow direct passthrough)",
  policyModeBadgeStandard: "Standard",
  policyModeBadgeStrict: "Strict",
  policyModeBadgePermissive: "Permissive",
  policyModeBadgeOff: "Off",
  policyDowngradeOffTitle: "Turn off Privacy Airlock?",
  policyDowngradeOffDescription:
    "Sensitive entities, API keys, and private keys will no longer be redacted or blocked before prompts are sent to cloud models.",
  policyDowngradeOffAction: "Turn off airlock",
  policyDowngradePermissiveTitle: "Switch to Permissive mode?",
  policyDowngradePermissiveDescription:
    "High-risk secrets such as private keys will no longer be blocked before going to cloud models. They will be pseudonymized automatically instead.",
  policyDowngradePermissiveAction: "Switch to permissive",
  policyOffBanner:
    "Privacy Airlock is turned off. Sensitive entities and secrets are sent directly to cloud models without redaction or blocking.",
  restoreStandardProtection: "Restore Standard Protection",
  shieldPendingTitle: "Decision required",
  shieldPendingDescription:
    "Outbound cloud request paused due to high-risk entities.",
  decisionPseudonymizeAndSend: "Pseudonymize & send",
  decisionFallbackLocal: "Fallback to local",
  decisionAbort: "Abort",
  decisionRecordedNotice:
    "Decision saved. Retry the paused request within 5 minutes.",
  glossaryHeading: "Custom protected glossary",
  glossaryHint:
    "Project codenames, internal companies, or client names to mask before cloud calls.",
  glossaryTermLabel: "Protected term",
  glossaryTermPlaceholder: "e.g. Project Nightingale",
  glossaryCategoryAria: "Select glossary category",
  glossaryAddAction: "Add term",
  glossaryEmpty: "No custom glossary terms configured.",
  glossaryRemoveAria: "Remove glossary term {term}",
  glossaryRemovedNotice: 'Removed "{term}" from protected glossary.',
  glossaryUndoRemove: "Undo",

  // Entity Categories
  categoryApiKey: "API Keys",
  categoryPrivateKey: "Private Keys",
  categoryJwt: "JWT Tokens",
  categoryBearerToken: "Bearer Tokens",
  categoryInternalIp: "Internal IPs",
  categoryEmail: "Emails",
  categoryPhone: "Phone Numbers",
  categoryCreditCard: "Payment Cards",
  categorySsn: "SSNs",
  categorySecret: "Secrets",
  categoryPerson: "People",
  categoryCompany: "Companies",
  categoryCustomTerm: "Custom Terms",
  categorySourceCode: "Source Code",
  categoryContract: "Contracts",

  // Hybrid Routing Matrix
  routingHeading: "Task-granularity routing matrix",
  routingDescription:
    "Assign each LingerX workload to run strictly locally, start locally with automatic cloud escalation, or route to cloud through the Privacy Airlock.",
  routingTierAria: "Select routing tier for {workload}",
  tierLocalOnly: "Local only",
  tierLocalFirstEscalate: "Local first, escalate",
  tierCloudWithAirlock: "Cloud + Airlock",
  tierCloudDirect: "Cloud direct",
  badgeZeroCloud: "Zero cloud",
  badgeAirlockProtected: "Airlock protected",
  badgeDirectCloud: "Direct cloud",
  thresholdsHeading: "Escalation thresholds",
  thresholdsToggle: "Thresholds",
  latencyBudgetLabel: "Latency budget (ms)",
  latencyBudgetError: "Enter a whole number of at least 500 ms.",
  minConfidenceLabel: "Min confidence (%)",
  minConfidenceError: "Enter a number between 0 and 100.",
  maxToolErrorsLabel: "Max consecutive tool errors",
  maxToolErrorsError: "Enter a whole number of at least 1.",
  thresholdsValidationSummary:
    "Fix the highlighted escalation threshold values before saving.",
  saveThresholdsAction: "Save thresholds",

  // Workload Names & Descriptions
  workloadBackgroundMemory: "Background memory",
  workloadBackgroundMemoryDesc:
    "Daily & weekly memory extraction, profile, and insight jobs.",
  workloadWikiRefresh: "Wiki refresh",
  workloadWikiRefreshDesc:
    "Background personal wiki synthesis and cross-linking passes.",
  workloadProactiveShadow: "Proactive shadow",
  workloadProactiveShadowDesc:
    "Routines, follow-up checks, and shadow rule evaluations.",
  workloadMeetingNotes: "Meeting notes",
  workloadMeetingNotesDesc:
    "Quick recording summaries and Ask-tab transcript answers.",
  workloadTitleGeneration: "Title generation",
  workloadTitleGenerationDesc: "Short room, thread, and note title synthesis.",
  workloadToolReview: "Tool review",
  workloadToolReviewDesc:
    "Safety and approval checks before executing sensitive tools.",
  workloadInteractiveChat: "Interactive chat",
  workloadInteractiveChatDesc:
    "Direct Room replies and Another Me conversation turns.",
  workloadDeepCoding: "Deep coding",
  workloadDeepCodingDesc:
    "High-effort software engineering and complex multi-file edits.",
  workloadTaskDelegation: "Task delegation",
  workloadTaskDelegationDesc:
    "Long-running autonomous Work Item and Document tasks.",

  // Savings Cockpit Card
  savingsHeading: "Local Model Savings",
  savingsMonthLabel: "Saved in {month}",
  savingsTokensOffloaded: "{tokens} offloaded locally",
  savingsReferenceModelAria: "Select reference cloud pricing model",
  savingsReferenceModelLabel: "Reference model",
  savingsOffloadRatioLabel: "Local offload split",
  savingsLocalShare: "Local {pct}%",
  savingsCloudShare: "Cloud {pct}%",
  savingsLocalCallsLabel: "Local calls",
  savingsCloudCallsLabel: "Cloud calls",
  savingsEscalatedCallsLabel: "Escalated",
  savingsCloudSpendLabel: "Cloud spend",
  savingsBreakdownHeading: "Per-workload savings breakdown",
  savingsBreakdownEmpty:
    "No model calls recorded yet for this month. Local executions will appear here automatically.",
  savingsColWorkload: "Workload",
  savingsColCalls: "Local / Cloud",
  savingsColTokens: "Local tokens",
  savingsColSaved: "Est. saved",
  tokenUnit: "tokens",
});
