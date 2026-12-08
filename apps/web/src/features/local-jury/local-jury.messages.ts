import { defineMessages } from "@/i18n/messages";

export const localJuryMessages = defineMessages("localJury", {
  // Composer light shield trigger & popover
  shieldTriggerAria: "Privacy Airlock and savings controls",
  shieldTriggerLabel: "Shield",
  shieldTriggerOff: "Off",
  shieldTriggerMasked: "{count} masked",
  shieldTriggerPending: "{count} pending",
  shieldPopoverTitle: "Privacy Airlock & Savings",
  shieldTabAirlock: "Airlock",
  shieldTabSavings: "Savings",
  shieldTabJury: "/jury",
  shieldScopeNotice:
    "Protects Pi BYOK and loopback HTTP proxy outbound requests. External closed OAuth clients are outside this proxy.",
  shieldDraftPreviewTitle: "Draft dual view",
  shieldDraftClean:
    "No sensitive tokens matched in the current draft. Type or paste to preview redaction.",
  shieldDraftCount: {
    one: "{count} item will be masked",
    other: "{count} items will be masked",
  },
  shieldDraftBlocked: {
    one: "{count} blocked by policy",
    other: "{count} blocked by policy",
  },
  shieldViewCloud: "Cloud sees",
  shieldViewOriginal: "My view",
  shieldHoverHint: "Hover or click to switch raw / redacted view",
  shieldRecentSentTitle: "Sent in this tab (RAM only)",
  shieldRecentSentEmpty: "No redacted messages sent in this tab session yet.",
  shieldOpenFullSettings: "Open full routing & pricing settings",
  shieldBubbleToggleAria: "Toggle original and cloud-redacted message view",
  shieldBubbleBadge: {
    one: "Airlock · {count} masked",
    other: "Airlock · {count} masked",
  },
  shieldBubbleCloudTag: "Cloud view (masked)",
  shieldBubbleOriginalTag: "My view (original)",
  shieldBubbleHoverPrompt: "Click or hover to peek cloud view",
  shieldDraftTruncated: "Preview scanned first 32,000 characters.",

  // Compact Savings Ledger inside composer popover
  savingsCompactTitle: "Monthly savings ledger",
  savingsCompactSaved: "Saved this month",
  savingsCompactSpent: "Cloud spent: {amount}",
  savingsCompactLocalRatio: "{pct}% local offload",
  savingsCompactCalls: "{local} local · {cloud} cloud · {escalated} escalated",
  savingsCompactEmpty:
    "No metered local or cloud calls recorded yet this month.",
  savingsRuntimeLocalReady: "Local model active",
  savingsRuntimeYielded: "Memory arbiter yielded → cloud fallback",
  savingsRuntimeCloudOnly: "Local unavailable → cloud fallback",
  savingsRuntimeModel: "Active: {model}",

  // Slash command layered menu
  slashSectionRoomActions: "Room actions",
  slashSectionAgentSkills: "Agent skills",
  slashJuryCommand: "/jury",
  slashJuryTitle: "Local Jury",
  slashJuryDescription:
    "Run a 1-card traffic-light verdict across perspectives without spamming the room",
  slashJuryHint: "Tip: type /jury followed by a topic and press Enter",

  // Quick launcher tab in popover
  juryQuickIntro:
    "Convene up to 4 viewpoints in one round and post a single collapsed verdict card to this room.",
  juryQuickLaunch: "Open /jury panel",
  juryQuickLaunchWithDraft: "Convene /jury with current draft",

  // Jury Composer Dialog
  juryDialogTitle: "Convene /jury verdict",
  juryDialogDescription:
    "Synthesizes multiple perspectives locally and posts one compact traffic-light card.",
  juryGuardLoading: "Checking unified memory guard…",
  juryGuardUnavailable:
    "Memory guard telemetry unavailable; single-local mode stays safe by default.",
  juryGuardConstrained24:
    "24 GB guard · max {active} active · concurrency {conc}",
  juryGuardStandardHost: "{gib} GiB host · concurrency {conc}",
  juryGuardPrefixCacheOn: "oMLX prefix cache",
  juryGuardSingleLocalLock: "1 local model lock",
  juryGuardBusy: "{active}/{max} debate running",
  juryTopicLabel: "Topic or decision",
  juryTopicPlaceholder:
    "e.g. Should we ship single-card collapsed verdicts before adding inline threads?",
  juryTopicCounter: "{count} / {max}",
  juryContextLabel: "Optional context",
  juryContextPlaceholder: "Constraints, deadline, trade-offs, or metrics…",
  juryModeLabel: "Jury mode",
  juryModeSingleLocal: "Single local · multi-persona",
  juryModeMultiLocal: "Multi-local",
  juryModeHybrid: "Hybrid · 1 local + Airlock cloud",
  juryModeHybridAirlockOffWarn:
    "Privacy Airlock is currently off. Switch Airlock to Standard or Strict before sending sensitive context to a cloud juror.",
  juryModelLabel: "Local model ID",
  juryModelPlaceholder: "Leave empty to use the active local model",
  juryCloudModelLabel: "Cloud juror model ID",
  juryCloudModelPlaceholder: "e.g. claude-sonnet-4-6",
  juryPersonasLabel: "Jurors ({count} selected)",
  juryRoundsLabel: "Rounds",
  juryRoundOption: {
    one: "{count} round",
    other: "{count} rounds",
  },
  juryRunAction: "Run jury",
  juryRunningAction: "Deliberating…",
  juryCancelRunAction: "Cancel run",
  juryRerunAction: "Run again",
  juryFormatLabel: "Room card format",
  juryFormatHtmlCard: "Collapsed HTML card",
  juryFormatTextSummary: "Plain-text summary",
  juryPostToRoomAction: "Post single card to room",
  juryPostingToRoomAction: "Posting…",
  juryPostedNotice: "Posted verdict card to the room.",
  juryErrorTopicRequired: "Enter a topic before convening the jury.",
  juryErrorTopicTooLong: "Keep the topic within {max} characters.",
  juryErrorPersonasRequired: "Select at least two juror personas.",
  juryErrorBusy:
    "Another jury deliberation is already running under the 24 GB memory guard. Wait for it to finish and retry.",
  juryErrorMultiLocalBlocked:
    "24 GB memory guard blocks co-loading multiple local models. Keep all local jurors on the same model or use Hybrid mode.",
  juryErrorCloudUnavailable:
    "No cloud model caller is configured for hybrid jury right now. Switch to single local multi-persona mode.",
  juryErrorSensitiveBlocked:
    "Verdict card contained a potential secret and was blocked from posting. Redact credentials and rerun.",
  juryErrorMissingCard:
    "Debate completed without a structured verdict_card payload.",

  // Built-in persona display strings
  personaSharpPmName: "Sharp PM",
  personaSharpPmRole: "Product",
  personaParanoidSecurityName: "Paranoid Security",
  personaParanoidSecurityRole: "Security",
  personaPragmaticArchitectName: "Pragmatic Architect",
  personaPragmaticArchitectRole: "Architecture",
  personaCostControllerName: "Cost Controller",
  personaCostControllerRole: "Cost & Memory",

  // Verdict card component
  verdictConsensus: "Consensus",
  verdictCaution: "Caution",
  verdictSplit: "Split",
  verdictSupportLabel: "Support",
  verdictCautionLabel: "Caution",
  verdictOpposeLabel: "Oppose",
  verdictAbstainLabel: "Abstain",
  verdictProviderLocal: "Local",
  verdictProviderCloud: "Cloud",
  verdictAirlockMasked: {
    one: "Airlock masked {count}",
    other: "Airlock masked {count}",
  },
  verdictKvDelta: "KV +{mib} MiB",
  verdictDetailsToggle: "Expand consensus, divergences & next steps",
  verdictConsensusHeading: "Consensus",
  verdictDivergencesHeading: "Key divergences",
  verdictNextStepsHeading: "Recommended next steps",
  verdictMetaSummary: "{rounds}r · {tokens} tok",
  verdictBudgetTruncated: "budget capped",
});
