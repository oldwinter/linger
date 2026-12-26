import { defineMessages } from "@/i18n/messages";

export const systemModelsMessages = defineMessages("systemModels", {
  title: "Background models",
  description:
    "View and configure which Computer, Runtime, and model each built-in background task uses. By default every task follows Another Me; set a custom route to isolate quota or queues.",
  descriptionSimple:
    "View and choose which computer and AI model each built-in background task uses. By default every task follows Another Me.",
  defaultTargetHeading: "Default target (Another Me)",
  defaultTargetNotPlaced:
    "Another Me is not placed on a Computer yet. Connect a Computer with a ready Runtime to enable background tasks.",
  defaultTargetNotPlacedSimple:
    "Another Me is not connected to a computer yet. Connect a computer with a ready AI service to enable background tasks.",
  defaultTargetHint:
    "Tasks set to Follow Another Me automatically inherit changes made to Another Me's Runtime or model.",
  defaultTargetHintSimple:
    "Tasks set to Follow Another Me automatically update whenever Another Me's AI service or model changes.",
  workloadsHeading: "System & background workers",
  loadError: "Couldn't load background model routes.",
  retryLoad: "Retry",
  noComputersHint:
    "No Local Computer is connected yet. Connect a Computer under Settings › Computers before assigning a custom route.",
  openComputers: "Open Settings › Computers",
  topologySummaryHeading: "Local AI routing overview",
  topologySummaryCounts: "{custom} custom · {following} following Another Me",
  topologySummaryFallbacks: "{count} fallback",
  openLocalModelsTopology: "View AI Routing Topology",
  openSystemMonitor: "System Monitor",

  // Workload titles and descriptions.
  workloadWikiTitle: "Wiki compiler",
  workloadWikiDescription:
    "Compiles bound Documents, chats, and meetings into Personal Wiki pages during nightly and manual refreshes.",
  workloadWikiLintTitle: "Wiki nightly lint",
  workloadWikiLintDescription:
    "Audits Personal Wiki pages for contradictions and unsupported claims. When following Another Me, uses a local cross-family check by default.",
  workloadMemoryTitle: "Personal Memory",
  workloadMemoryDescription:
    "Runs daily and weekly summaries, fact extraction, tracking updates, and background memory synthesis.",
  workloadAgentMemoryTitle: "Agent working memory",
  workloadAgentMemoryDescription:
    "Extracts session lessons and consolidates Agent working memory (MEMORY.md) in tool-free background passes.",
  workloadProfileInsightTitle: "Profile & insights",
  workloadProfileInsightDescription:
    "Updates your Personal Profile and generates daily insights.",
  workloadVoiceTitle: "Voice & meeting notes",
  workloadVoiceDescription:
    "Summarizes recorded meetings and answers Voice Ask questions.",
  workloadApprovalTitle: "Permission review",
  workloadApprovalDescription:
    "Reviews background tool permission requests before execution.",
  workloadLookAroundTitle: "Look Around sweeps",
  workloadLookAroundDescription:
    "Runs scheduled read-only workspace and channel sweeps to surface actionable suggestions.",
  workloadTriageTitle: "Event triage",
  workloadTriageDescription:
    "Pre-filters incoming external events and conversation windows before waking Another Me.",
  workloadRoutineDefaultTitle: "Automation default",
  workloadRoutineDefaultDescription:
    "Default lower-cost model target for background Automations unless an Automation specifies an override.",

  // Status badges and effective target labels.
  badgeCustom: "Custom route",
  badgeFallback: "Fallback to Another Me",
  effectiveTargetLabel: "Active target:",
  effectiveTargetUnresolved: "Not placed yet",
  fallbackComputerRemoved:
    "Configured Computer is no longer available; running on Another Me instead.",
  runtimeDefaultModel: "Runtime default",
  runtimeDefaultModelSimple: "Service default",
  taskDefaultEffort: "Task default",

  // Explicit temperature & sampling controls.
  temperatureFieldLabel: "Sampling temperature",
  temperatureFieldLabelSimple: "Response steadiness (temperature)",
  temperatureInputLabel: "Sampling temperature for {workload}",
  temperatureSliderLabel: "Adjust sampling temperature for {workload}",
  temperatureSummaryRecommended: "Temp {temp} ({family} recommended)",
  temperatureSummaryGeneric: "Temp {temp} (General default)",
  temperatureSummaryCustom: "Temp {temp} (Custom)",
  temperatureSummaryUnsupported: "Temp: model default",
  temperatureBadgeRecommended: "{family} recommended",
  temperatureBadgeGeneric: "General default",
  temperatureBadgeCustom: "Custom",
  temperatureBadgeUnsupported: "Model default",
  temperatureUnsupportedModel:
    "This reasoning model uses a fixed sampling temperature. Custom temperature overrides are disabled and will not be sent.",
  temperatureUnsupportedModelSimple:
    "This model manages its own temperature automatically, so manual adjustment is turned off.",
  temperatureUnsupportedRuntime:
    "This Runtime manages sampling temperature itself and does not accept per-route temperature overrides.",
  temperatureUnsupportedRuntimeSimple:
    "This AI service manages temperature automatically, so manual adjustment is turned off.",
  temperatureUnsupportedLookAround:
    "Look Around runs as a read-only workspace session and follows the selected model's default temperature.",
  temperatureUnsupportedLookAroundSimple:
    "Look Around automatically follows the selected model's default steadiness.",
  temperatureResetAction: "Reset to recommended ({temp})",
  temperatureResetToDefaultAction: "Reset to model default",
  temperatureCloudHint:
    "Following {model}'s default sampling temperature unless you enter a custom override (0-{maxTemp}).",
  temperatureCloudHintSimple:
    "Automatically follows this model's default steadiness unless you enter a custom value (0-{maxTemp}).",
  temperatureModelHint:
    "Different local models work best at different temperatures. Current recommendation for {model}: {temp} for background tasks (chat default {chatTemp}).",
  temperatureModelHintSimple:
    "Each local model works best at a slightly different temperature — automatically tuned to {temp} for this model.",
  temperatureRationaleSpark:
    "Spark-X2.6 defaults to high creativity in chat (1.0), so background structured tasks run best at low temperature (0.2) with thinking off for fast, valid JSON.",
  temperatureRationaleQwen:
    "Qwen3 / Qwen4 thinking models can fall into repetition loops at 0.0; moderate low temperature (0.4) keeps output both stable and loop-free.",
  temperatureRationaleDeepSeek:
    "DeepSeek-R1 reasoning models can collapse at 0.0; moderate temperature (0.5) prevents greedy repetition while preserving structure.",
  temperatureRationaleGemma:
    "Gemma instruction models perform reliably at low temperature (0.2) for structured classification and extraction.",
  temperatureRationaleInstruct:
    "Non-thinking instruction models produce crisp, deterministic structured outputs at very low temperature (0.15-0.2).",
  temperatureRationaleLfm:
    "LFM models are calibrated for very low temperature (0.1) structured execution.",
  temperatureRationaleThinkingBalanced:
    "Balanced low temperature (0.3) keeps background reasoning stable without greedy repetition.",
  temperatureRationaleGeneric:
    "Unrecognized model family; using a conservative general background default (0.3). You can override it anytime.",
  effortSummaryPill: "Thinking: {effort}",
  effortLightSynthesisSummary:
    "Thinking · Light: {light} · Synthesis: {synthesis}",
  effortLightSynthesisSummarySimple:
    "Light checks: {light} thinking · Deep summaries: {synthesis} thinking",

  // Parameter size tier labels.
  tierSmallBadge: "{size} · Compact (<=6B)",
  tierMediumBadge: "{size} · Mid-size (7B-19B)",
  tierLargeBadge: "{size} · Large (>=20B)",
  tierUnknownBadge: "Cloud / custom model",
  tierUnknownLocalBadge: "Local model (size unknown)",

  // Editor controls.
  modeLabel: "Routing mode for {workload}",
  modeFollowAnotherMe: "Follow Another Me",
  modeCustom: "Custom Runtime & model",
  modeCustomSimple: "Choose model manually",
  computerFieldLabel: "Computer",
  computerLabel: "Computer for {workload}",
  runtimeFieldLabel: "Runtime",
  runtimeFieldLabelSimple: "AI service",
  runtimeLabel: "Runtime for {workload}",
  runtimeLabelSimple: "AI service for {workload}",
  modelFieldLabel: "Model",
  modelLabel: "Model for {workload}",
  effortFieldLabel: "Thinking effort",
  effortFieldLabelSimple: "Thinking depth",
  effortLabel: "Thinking effort for {workload}",
  effortNone: "Off",
  effortLow: "Low",
  effortMedium: "Medium",
  effortHigh: "High",
  computerOfflineLabel: "{name} (offline)",
  runtimeNotReadyLabel: "{name} (not ready)",
  saveAction: "Save",
  saveLabel: "Save route for {workload}",
  resetAction: "Follow Another Me",
  resetLabel: "Restore {workload} to Follow Another Me",
  savedNotice: "Saved route for {workload}.",
  saveFailed: "Couldn't save route. Check the selected Computer and try again.",

  // Token-saving preset card.
  presetHeading: "Token-saving preset",
  presetHeadingSimple: "Smart local model preset",
  presetDescription:
    "Choose how background workloads split between your local or lower-cost model and Another Me, with per-model recommended temperature and thinking effort.",
  presetDescriptionSimple:
    "Let your local model handle lightweight background checks automatically while keeping complex writing on your main assistant.",
  presetBadgeActive: "Preset active",
  presetBadgePartial: "{routed}/{total} routed",
  presetBadgeFollowing: "Following Another Me",
  presetComputerLabel: "Computer for token-saving preset",
  presetRuntimeLabel: "Runtime for token-saving preset",
  presetRuntimeLabelSimple: "AI service for smart local model preset",
  presetModelLabel: "Target model for token-saving preset",
  presetModelFieldLabel: "Target model",
  presetRecommendedBadge: "Recommended",
  presetStrategySmartTitle: "Smart tiered",
  presetStrategySmartTitleSimple: "Smart split",
  presetStrategySmartSmallDesc:
    "Best for <=6B local models: routes fast, structured checks (triage, permission review, agent working memory) locally with low temperature & thinking off, keeping heavy synthesis (Wiki, Personal Memory, Look Around) on Another Me.",
  presetStrategySmartMediumDesc:
    "Best for 7B-19B local models: routes lightweight + everyday memory & profile workloads locally, keeping heavy Wiki compilation and Look Around sweeps on Another Me.",
  presetStrategySmartLargeDesc:
    "Large local or cloud target (>=20B): capable of handling all 9 background workloads directly with model-tuned temperature and low thinking.",
  presetStrategySmartUnknownDesc:
    "Unknown local model size: conservatively routes fast structured checks (triage, permission review, agent working memory) locally while keeping heavy synthesis on Another Me.",
  presetStrategySmartSimpleDesc:
    "Puts quick background checks on your local model and keeps long summaries on your main assistant for reliable quality.",
  presetStrategyAllTitle: "All local (all 9 tasks)",
  presetStrategyAllTitleSimple: "Run all 9 tasks locally",
  presetStrategyAllDesc:
    "Routes all 9 background workloads to the selected model using its recommended background temperature and low/off thinking effort.",
  presetStrategyAllSimpleDesc:
    "Runs every background task on the selected local model to maximize cloud savings.",
  presetSmallModelAllWarning:
    "Compact model notice ({size}): running Wiki compilation, Personal Memory synthesis, and Look Around sweeps on a <=6B model may take noticeably longer or drop nuance. Recommended low temperature ({temp}) and off/low thinking will be applied automatically.",
  presetSmallModelAllWarningSimple:
    "Heads up: this compact model ({size}) is great for quick checks, but long Wiki and memory summaries may run slower or miss details.",
  presetWorkloadsLabel:
    "Background workload plan ({routed} local · {kept} on Another Me)",
  presetWorkloadsAllLabel: "Affected background workloads ({count})",
  presetWorkloadTagLocal: "Local · {effort}",
  presetWorkloadTagAnotherMe: "Another Me",
  presetVoiceExcludedNote:
    "Voice & meeting notes stays unchanged unless configured individually below.",
  presetApplyAction: "Apply to {count} background workloads",
  presetApplySmartAction:
    "Apply smart tiered ({routed} local, {kept} Another Me)",
  presetResetAction: "Reset to follow Another Me",
  presetAppliedNotice: "Routed {count} background workloads to {target}.",
  presetAppliedTieredNotice:
    "Applied smart tiered preset: {routed} local ({target}), {kept} kept on Another Me.",
  presetNoTargetNotice:
    "No eligible target was found. Select a Computer and Runtime, then try again.",
  presetNoTargetNoticeSimple:
    "No eligible target was found. Select a computer and AI service, then try again.",
  presetResetNotice: "Reset {count} workloads to follow Another Me.",
  presetApplyFailed:
    "Couldn't apply the token-saving preset. Check the selected Computer and try again.",

  // SavingsLedger impact surface.
  savingsHeading: "Background cost savings",
  savingsOpenPrivacyAirlock: "Privacy Airlock",
  savingsOfflineHint:
    "Connect an online Computer to see monthly USD savings and local vs. cloud token offload from SavingsLedger.",
  savingsUnavailableHint:
    "Live SavingsLedger telemetry isn't available from this Computer yet. Background calls will appear once local routing telemetry is active.",
});
