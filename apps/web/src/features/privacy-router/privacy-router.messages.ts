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
  policyDescStandard:
    "Recommended: auto-masks personal info and keys; pauses on private keys.",
  policyDescStrict:
    "Pauses for confirmation whenever API keys, IDs, payment cards, or private keys appear.",
  policyDescPermissive:
    "Auto-masks all detected sensitive items without pausing requests.",
  policyDescOff:
    "Protection paused. Content is sent as-is until you turn protection back on.",
  policyLevelLabel: "Protection level",
  localClassifierLabel: "Local semantic detection",
  localClassifierHint:
    "Uses an already-loaded local model to catch names, companies, and contract clauses without loading extra models.",
  localClassifierOn: "On",
  localClassifierOff: "Off",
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

  // Dual Privacy Classifier Engine Selector & Comparison Lab
  classifierEngineHeading: "Privacy detection engine",
  classifierEngineDescription:
    "Choose which local detector backs Privacy Shield before prompts leave your Mac, or compare Hot Local LLM against Dedicated ONNX NER side by side.",
  engineL1Title: "L1 Rules Only",
  engineL1Meta: "< 1 ms · 0 extra RAM",
  engineL1Desc:
    "Deterministic regex, ID checksums, API keys, and your custom glossary.",
  engineDedicatedNerTitle: "Dedicated ONNX NER",
  engineDedicatedNerMeta: "~30–80 ms · ~250 MB CPU",
  engineDedicatedNerDesc:
    "Always-on lightweight PII/NER model (GLiNER / Piiranha ONNX) on CPU without loading an LLM.",
  engineHotLlmTitle: "Hot Local LLM",
  engineHotLlmMeta: "~400–1500 ms · 0 extra RAM",
  engineHotLlmDesc:
    "Reuses an already-loaded local model for context-aware names and contract clauses; never cold-loads.",
  engineCascadeTitle: "Cascade (NER + Hot LLM)",
  engineCascadeMeta: "Highest recall · parallel",
  engineCascadeDesc:
    "Runs Dedicated NER and Hot Local LLM in parallel and merges spans with L1 rules.",
  engineStatusReady: "Ready",
  engineStatusActive: "Active",
  engineStatusOffline: "Offline",
  engineStatusNoHotModel: "No hot model loaded",
  engineStatusModelRss: "{model} · {rss} MB",
  engineUseAction: "Use this engine",
  engineActiveLabel: "Active engine",
  nerSidecarSetupHint:
    "To test Dedicated ONNX NER locally, start the loopback sidecar:",
  compareLabHeading: "Engine Comparison Lab",
  compareLabDescription:
    "Paste a sample prompt to run Hot Local LLM and Dedicated ONNX NER side by side in memory. Test text is never logged or stored.",
  compareSampleLabel: "Quick samples:",
  compareSampleCredentials: "Keys & CN PII",
  compareSampleCredentialsText:
    "Forward Q3 invoice to Dr. Elena Rostova (elena@northstar.io, 13800138000, ID 11010519491231002X) with key sk-live-9876543210abcdefghij from 10.24.8.15.",
  compareSampleSemantic: "Names & Deal Context",
  compareSampleSemanticText:
    "Ask Lin Wei at Xinghe Cloud to review the Project Helios term sheet with Northstar Holdings before Friday.",
  compareSampleTechTrap: "False-Positive Trap",
  compareSampleTechTrapText:
    "Compare React, TypeScript, PostgreSQL, Redis, Docker, and Tailscale on DNS 8.8.8.8 for release v10.0.1.2.3.",
  compareSampleContract: "Mixed Contract Excerpt",
  compareSampleContractText:
    "Between Meridian Capital and Mr. Marcus Chen (13911112222): db postgres://svc:topSecret99@172.16.0.12:5432/core, card 4532-0151-1283-0366.",
  compareInputLabel: "Test prompt",
  compareInputPlaceholder:
    "Paste a prompt with names, companies, phones, or keys to compare engines…",
  compareRunAction: "Run side-by-side compare",
  compareRunningAction: "Comparing engines…",
  compareSummaryL1: "L1 rules: {count}",
  compareSummaryAgreed: "L2 agreed: {count}",
  compareSummaryOnlyHotLlm: "Hot LLM only: {count}",
  compareSummaryOnlyNer: "Dedicated NER only: {count}",
  compareTrackFindings: {
    one: "{count} finding",
    other: "{count} findings",
  },
  compareTrackLatency: "{ms} ms",
  compareTrackUnavailable: "Engine unavailable — fell back to L1 rules only.",
  compareTrackDegraded: "Engine returned an error — fell back to L1 rules.",
  compareTrackNoFindings: "No sensitive items detected.",
  compareHighlightedLabel: "Detected spans",
  compareMaskedLabel: "Sent to cloud (masked)",
  compareSourceL1: "L1",
  compareSourceHotLlm: "Hot LLM",
  compareSourceNer: "NER",
  compareSecondaryTracksToggle: "L1 baseline & Cascade tracks",
});
