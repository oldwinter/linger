import { defineMessages } from "@/i18n/messages";

export const privacyRouterStrings = defineMessages("privacyRouter", {
  pageTitle: "Privacy Airlock",
  pageDescription:
    "Reversibly mask secrets and PII in volatile local RAM before proxied cloud requests, and track local inference savings.",
  refreshAction: "Refresh",
  loading: "Loading Privacy Airlock status",
  loadErrorTitle: "Unable to load Privacy Airlock status.",
  retryAction: "Try again",
  noComputerTitle: "No local computer connected",
  noComputerDescription:
    "Connect a local computer in Settings → Computers to configure Privacy Airlock and inspect local savings.",
  openComputersAction: "Open Computers",
  computersLoadError: "Unable to load local computers.",

  // Honest coverage notice
  coverageHeading: "Where Privacy Airlock applies",
  coverageProtectedRuntimes:
    "Active proxy redaction & SSE stream restoration protect Pi BYOK and Magpie External Gateway Tier-1 runtimes (Claude Code, Codex, Pi, OpenCode).",
  coverageDirectNote:
    "Local models never leave your computer. Direct native subscriptions without Magpie gateway takeover bypass the proxy and show pre-send warnings only.",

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
  policyDescStandard:
    "Recommended: auto-masks personal info and keys; pauses on private keys.",
  policyDescStrict:
    "Pauses for confirmation whenever API keys, IDs, payment cards, or private keys appear.",
  policyDescPermissive:
    "Auto-masks all detected sensitive items without pausing requests.",
  policyDescOff:
    "Protection paused. Content is sent as-is until you turn protection back on.",
  policyLevelLabel: "Protection level",
  localClassifierLabel: "Hot local model semantic check",
  localClassifierHint:
    "Reuses an already-loaded local model to catch names, companies, and contract clauses; never cold-loads extra models.",
  localClassifierOn: "On",
  localClassifierOff: "Off",
  hotLlmReadyBadge: "Hot model ready · {model}",
  hotLlmColdBadge: "No hot model loaded · L1 rules active",
  shieldMemoryFooterNote:
    "Originals stay in local memory only and are never saved to disk.",
  shieldClearSessionLink: "Clear session",
  shieldSessionProtectedHeading: "Protected in this session",
  shieldRestoredBadge: "Restored {count}",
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

  // Workload Names (used in Savings Cockpit per-workload breakdown)
  workloadBackgroundMemory: "Background memory",
  workloadWikiRefresh: "Wiki refresh",
  workloadProactiveShadow: "Proactive shadow",
  workloadMeetingNotes: "Meeting notes",
  workloadTitleGeneration: "Title generation",
  workloadToolReview: "Tool review",
  workloadInteractiveChat: "Interactive chat",
  workloadDeepCoding: "Deep coding",
  workloadTaskDelegation: "Task delegation",

  // Savings Cockpit Card
  savingsHeading: "Local Model Savings",
  savingsScopeNote:
    "Tracks host-wide local vs. cloud token volume recorded by your connected runtime.",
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
  savingsLocalSegment: "Local",
  savingsCloudSegment: "Cloud",
  savingsWorkloadLocalPct: "{pct}% local",
  savingsWorkloadShareLabel: "Local offload proportion",
  savingsPresetLink: "Configure token-saving preset",
  tokenUnit: "tokens",

  // Live Dry-Run Redaction Tester
  testerHeading: "Live redaction tester",
  testerDescription:
    "Dry-run the active Privacy Airlock detector on this computer in memory. Test text is never logged, stored, or added to your live session vault.",
  testerSampleLabel: "Quick samples:",
  testerSampleCredentials: "Keys & PII",
  testerSampleCredentialsText:
    "Forward Q3 invoice to Dr. Elena Rostova (elena@northstar.io, 13800138000, ID 11010519491231002X) with key sk-live-9876543210abcdefghij from 10.24.8.15.",
  testerSampleSemantic: "Names & Deal Context",
  testerSampleSemanticText:
    "Ask Lin Wei at Xinghe Cloud to review the Project Helios term sheet with Northstar Holdings before Friday.",
  testerSampleContract: "Mixed Contract Excerpt",
  testerSampleContractText:
    "Between Meridian Capital and Mr. Marcus Chen (13911112222): db postgres://svc:topSecret99@172.16.0.12:5432/core, card 4532-0151-1283-0366.",
  testerInputLabel: "Sample prompt",
  testerInputPlaceholder:
    "Paste a prompt with emails, keys, IDs, or protected glossary terms to preview cloud masking…",
  testerEngineL1: "Engine: L1 deterministic rules + glossary",
  testerEngineHotLlm: "Engine: L1 + Hot Local LLM ({model})",
  testerHotLlmColdFallback: "No hot local model loaded — previewing L1 rules.",
  testerHotLlmDegraded: "Hot local model unavailable — fell back to L1 rules.",
  testerRunAction: "Test redaction",
  testerRunningAction: "Testing…",
  testerFindingsCount: {
    one: "{count} entity masked",
    other: "{count} entities masked",
  },
  testerLatency: "{ms} ms",
  testerSemanticBonus: {
    one: "+{count} semantic",
    other: "+{count} semantic",
  },
  testerNoFindings: "No sensitive entities detected in this text.",
  testerMaskedLabel: "What the cloud model would receive",
});

export const privacyPausedBadgeStrings = defineMessages(
  "privacyPausedBadgeLingerx",
  {
    hotLlmPausedBadge: "Protection paused",
    shieldPaused: "Paused",
    shieldVolatileNoticeActive:
      "Masked entity mappings for this session are kept only in volatile local RAM and are never written to disk or logged.",
    shieldVolatileNoticePaused:
      "Protection is paused; new requests pass through as-is. If this session already has masked mappings, they remain only in volatile local RAM and are never written to disk or logged.",
  },
);
