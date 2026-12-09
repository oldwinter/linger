import { defineMessages } from "@/i18n/messages";

export const localJuryMessages = defineMessages("localJury", {
  // Composer quiet Privacy Shield trigger & single-card popover
  shieldTriggerAria: "Privacy protection status and controls",
  shieldTriggerLabel: "Privacy",
  shieldTriggerOff: "Paused",
  shieldTriggerMasked: "{count} protected",
  shieldTriggerPending: "{count} needs review",
  shieldTriggerDirectWarn: "Direct · {count} found",
  shieldTriggerTooltipProtected:
    "Local privacy protection is active for this chat",
  shieldTriggerTooltipLocal:
    "Running on a local model — content stays on this computer",
  shieldTriggerTooltipDirect:
    "{runtime} connects directly — pre-send sensitive check is active",
  shieldTriggerTooltipMixed:
    "Local privacy protection is active for proxied cloud requests",
  shieldTriggerTooltipOff: "Privacy protection is paused",
  shieldPopoverTitle: "Privacy protection",
  shieldChannelLocalTitle: "Private on this computer",
  shieldChannelLocalBody:
    "This chat uses a local model. Your messages stay on this computer and never go to a cloud provider.",
  shieldChannelProtectedTitle: "Protecting this chat",
  shieldChannelProtectedBody:
    "Phone numbers, keys, and protected words are replaced locally before reaching the cloud, then restored in replies.",
  shieldChannelDirectTitle: "Direct via {runtime}",
  shieldChannelDirectBody:
    "{runtime} connects directly and cannot auto-replace traffic. Sensitive items in your draft still trigger a pre-send reminder so you can mask them in one click.",
  shieldChannelMixedTitle: "Protecting supported cloud traffic",
  shieldChannelMixedBody:
    "Requests sent through local proxy or BYOK are masked on this computer before reaching the cloud, then restored automatically.",
  shieldChannelOffTitle: "Privacy protection is paused",
  shieldChannelOffBody:
    "Sensitive items and keys will be sent as-is until you turn protection back on.",
  shieldDraftPreviewTitle: "Current draft preview",
  shieldDraftCount: {
    one: "{count} item will be protected before sending",
    other: "{count} items will be protected before sending",
  },
  shieldDraftBlocked: {
    one: "{count} needs confirmation",
    other: "{count} need confirmation",
  },
  shieldDraftDirectWarning: {
    one: "{count} sensitive item found · {runtime} sends directly",
    other: "{count} sensitive items found · {runtime} sends directly",
  },
  shieldDraftMaskInPlace: "Mask in draft",
  shieldDraftSettingsLink: "Rules",
  shieldViewCloud: "Cloud sees",
  shieldViewOriginal: "My view",
  shieldHoverHint: "Hover or click to switch between your view and cloud view",
  shieldRecentSentTitle: "Protected in this tab (memory only)",
  shieldOpenFullSettings: "Routing & savings settings",
  shieldSavingsBadge: "Saved {amount} this month",
  shieldBubbleToggleAria: "Toggle original and cloud-masked message view",
  shieldBubbleBadge: {
    one: "Protected · {count} masked",
    other: "Protected · {count} masked",
  },
  shieldBubbleCloudTag: "Sent to cloud (masked)",
  shieldBubbleHoverPrompt: "Click or hover to see what the cloud received",
  shieldDraftTruncated: "Preview scanned first 32,000 characters.",
  shieldReplyReceiptToggleAria:
    "Toggle local proxy protection details for this reply",
  shieldReplyReceiptProtectedAndRestored: {
    one: "Protected {count} item before cloud send & restored locally",
    other: "Protected {count} items before cloud send & restored locally",
  },
  shieldReplyReceiptProtectedOnly: {
    one: "Protected {count} item before cloud send",
    other: "Protected {count} items before cloud send",
  },
  shieldReplyReceiptDetailMeta: {
    one: "Verified by local proxy ({count} request) · includes context read by Agent tools · originals stay in local memory",
    other:
      "Verified by local proxy ({count} requests) · includes context read by Agent tools · originals stay in local memory",
  },
  shieldBackendEventsTitle: "Verified local proxy activity",
  shieldBackendEventMasked: {
    one: "Hidden {count} item",
    other: "Hidden {count} items",
  },
  shieldBackendEventRestored: {
    one: "Restored {count}",
    other: "Restored {count}",
  },
  shieldBackendEventBlocked: "Paused for confirmation",
  shieldSendGuardTitleProtected: {
    one: "Paused before sending · {count} high-risk item detected",
    other: "Paused before sending · {count} high-risk items detected",
  },
  shieldSendGuardBodyProtected:
    "Sending this as-is will be blocked by your privacy rules. Mask it in one click before sending, or edit your draft.",
  shieldSendGuardTitleDirect: {
    one: "{count} high-risk item detected · {runtime} connects directly",
    other: "{count} high-risk items detected · {runtime} connects directly",
  },
  shieldSendGuardBodyDirect:
    "{runtime} cannot auto-mask traffic on this computer. Mask these items in one click before sending so the raw values never leave.",
  shieldSendGuardMaskAndSend: "Mask & send",
  shieldSendGuardEditDraft: "Back to edit",
  shieldSendGuardSendAnyway: "Send original anyway",
  shieldInlineDecisionInFlightTitle: "Cloud request paused for confirmation",
  shieldInlineDecisionInFlightBody:
    "High-risk sensitive content was found before leaving this computer. Approving masks it locally and seamlessly resumes this reply.",
  shieldInlineDecisionBlockedTitle: "High-risk cloud request blocked",
  shieldInlineDecisionBlockedBody:
    "Approve local masking to automatically resume the Agent without exposing raw secrets.",
  shieldInlineDecisionInFlightBadge: "Live · waiting",
  shieldInlineDecisionResumeInFlight: "Mask & continue",
  shieldInlineDecisionApproveAndResume: "Mask & auto-resume",
  shieldInlineDecisionFallbackLocal: "Use local model",
  shieldInlineDecisionAbort: "Cancel request",
  shieldInlineDecisionResumedToast:
    "Approved with local masking — continuing response.",
  shieldInlineDecisionAutoResumeToast:
    "Approved with local masking — resuming automatically.",
  shieldInlineDecisionFallbackToast:
    "Blocked from cloud — switch to a local model to continue privately.",
  shieldInlineDecisionAbortedToast: "Blocked request cancelled.",
  shieldInlineDecisionAutoResumePrompt:
    "Continue the previous response now that privacy masking is approved.",

  // Slash command layered menu
  slashSectionRoomActions: "Room actions",
  slashSectionAgentSkills: "Agent skills",
  slashJuryCommand: "/jury",
  slashJuryTitle: "Local Jury",
  slashJuryDescription:
    "Run a 1-card traffic-light verdict across perspectives without spamming the room",
  slashJuryHint: "Tip: type /jury followed by a topic and press Enter",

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
    "Privacy protection is currently off. Switch to Standard or Strict before sending sensitive context to a cloud juror.",
  juryModelLabel: "Local model ID",
  juryModelPlaceholder: "Leave empty to use the active local model",
  juryCloudModelLabel: "Cloud juror model ID",
  juryCloudModelPlaceholder: "e.g. claude-sonnet-4-6",
  juryPersonasLabel: "Jurors ({count} selected)",
  juryPackLabel: "Preset pack",
  juryPackStandard: "Standard jury",
  juryPackMagi: "Nightly MAGI Reading",
  juryMagiGroundingLabel: "Personal Wiki & Obsidian grounding scope",
  juryMagiGroundingPlaceholder:
    "e.g. Personal Wiki, Obsidian architecture and benchmark notes…",
  juryMagiGroundingDefault: "Personal Wiki & Obsidian notes",
  juryMagiIsolationHint:
    "Read-only isolation · local 24 GB prefix cache · no automatic Wiki writes",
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
  juryErrorServiceUnavailable:
    "Local AI service is unavailable right now. Start Local AI services and try again.",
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
  personaMagiMelchiorName: "MELCHIOR",
  personaMagiMelchiorRole: "Empirical Verifier",
  personaMagiBalthasarName: "BALTHASAR",
  personaMagiBalthasarRole: "Personal Vault Skeptic",
  personaMagiCasperName: "CASPER",
  personaMagiCasperRole: "Migration Architect",

  // Verdict card component
  verdictMagiBadge: "Nightly MAGI Reading",
  verdictMagiSyncAligned: "{leading}/{total} aligned ({stance})",
  verdictMagiSyncAlignedWithDivergence: {
    one: "{leading}/{total} aligned ({stance}) · {count} Divergence",
    other: "{leading}/{total} aligned ({stance}) · {count} Divergences",
  },
  verdictMagiSyncConsensus: "{leading}/{total} Consensus",
  verdictMagiSyncNoConsensus: "No consensus",
  verdictMagiSyncNoVotes: "No votes",
  verdictMagiSyncWithDivergence: {
    one: "{leading}/{total} Consensus · {count} Divergence",
    other: "{leading}/{total} Consensus · {count} Divergences",
  },
  verdictMagiPropositionsHeading:
    "Decision propositions (read-only until you choose)",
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
    one: "Protected {count}",
    other: "Protected {count}",
  },
  verdictKvDelta: "KV +{mib} MiB",
  verdictDetailsToggle: "Expand consensus, divergences & next steps",
  verdictConsensusHeading: "Consensus",
  verdictDivergencesHeading: "Key divergences",
  verdictNextStepsHeading: "Recommended next steps",
  verdictMetaSummary: "{rounds}r · {tokens} tok",
  verdictBudgetTruncated: "budget capped",

  // Mode A Smart Hybrid Escalation & Level 2 Privacy Check Card
  slashCloudCommand: "/cloud",
  slashCloudTitle: "Escalate to cloud partner",
  slashCloudDescription:
    "Run privacy check locally, auto-mask sensitive info, and delegate a complex task to your cloud partner",
  slashCloudHint: "Tip: type /cloud followed by your task",
  shieldReplyReceiptEscalatedAndRestored: {
    one: "Protected {count} item via {target} · restored",
    other: "Protected {count} items via {target} · restored",
  },
  shieldReplyReceiptEscalatedOnly: {
    one: "Protected {count} item via {target}",
    other: "Protected {count} items via {target}",
  },
  shieldReplyReceiptRouteBadge: "Local → {target}",
  shieldSilentEscalationToast: {
    one: "Protected {count} item silently → {target}",
    other: "Protected {count} items silently → {target}",
  },
  smartHybridSectionTitle: "Smart Hybrid (Local-First)",
  smartHybridSectionDesc:
    "Routine chats stay 100% local; complex tasks or /cloud auto-mask PII and escalate to your cloud partner.",
  smartHybridToggleOn: "On",
  smartHybridToggleOff: "Off",
  smartHybridPartnerLabel: "Cloud partner",
  smartHybridPartnerAria:
    "Select cloud partner runtime for Smart Hybrid escalation",
  smartHybridAutoComplexLabel: "Auto-escalate complex tasks",
  smartHybridSilentLevel1Label: "Silent auto-mask for standard PII",
  smartHybridSilentLevel1Hint:
    "Mask phones, emails, and names silently; pause only for critical secrets or strict mode.",
  smartHybridTriggerBadge: "Hybrid",
  escalationCardTitle: "Privacy check before escalating to {target}",
  escalationCardSubtitle:
    "Detected {count} sensitive items before routing from your local model. Review what will be masked.",
  escalationChannelProtected: "Airlock dual-protected",
  escalationChannelDirect: "Brief-only direct channel",
  escalationWorkspaceWarning:
    "This direct runtime cannot be proxied if granted workspace access. Only the scrubbed brief is protected.",
  escalationReasonUserRequested: "Requested via /cloud",
  escalationReasonDeepCoding: "Complex multi-block code task",
  escalationReasonLongContext: "Long-context analysis",
  escalationReasonMultiDoc: "Multi-document synthesis",
  escalationReasonDefault: "Complex task escalation",
  escalationChecklistHeading: "Matched items ({masked}/{total} will be masked)",
  escalationChecklistHint:
    "Uncheck false positives if you want them sent as-is.",
  escalationPreviewHeading: "Cloud inbox preview (what {target} receives)",
  escalationUnmaskedTag: "unmasked",
  escalationActionMaskAndEscalate: {
    one: "Mask {count} item & escalate",
    other: "Mask {count} items & escalate",
  },
  escalationActionEscalateClean: "Escalate to {target}",
  escalationActionStayLocal: "Stay local",
  escalationActionSendOriginalOnce: "Send original once",
  escalationDoneMasked: "Approved · masked and escalated to {target}",
  escalationDoneOriginal: "Approved · sent original once to {target}",
  escalationDoneStayLocal: "Declined · kept on local model",
  escalationDoneExpired: "Expired · kept on local model",
  escalationPreparingLabel: "Checking privacy before escalating to {target}…",
});
