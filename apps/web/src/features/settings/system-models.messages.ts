import { defineMessages } from "@/i18n/messages";

export const systemModelsMessages = defineMessages("systemModels", {
  title: "Background models",
  description:
    "View and configure which Computer, Runtime, and model each built-in background task uses. By default every task follows Another Me; set a custom route to isolate quota or queues.",
  defaultTargetHeading: "Default target (Another Me)",
  defaultTargetNotPlaced:
    "Another Me is not placed on a Computer yet. Connect a Computer with a ready Runtime to enable background tasks.",
  defaultTargetHint:
    "Tasks set to Follow Another Me automatically inherit changes made to Another Me's Runtime or model.",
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
  taskDefaultEffort: "Task default",

  // Editor controls.
  modeLabel: "Routing mode for {workload}",
  modeFollowAnotherMe: "Follow Another Me",
  modeCustom: "Custom Runtime & model",
  computerFieldLabel: "Computer",
  computerLabel: "Computer for {workload}",
  runtimeFieldLabel: "Runtime",
  runtimeLabel: "Runtime for {workload}",
  modelFieldLabel: "Model",
  modelLabel: "Model for {workload}",
  effortFieldLabel: "Thinking effort",
  effortLabel: "Thinking effort for {workload}",
  effortNone: "Off",
  effortLow: "Low",
  effortMedium: "Medium",
  effortHigh: "High",
  computerOfflineLabel: "{name} (offline)",
  runtimeNotReadyLabel: "{name} (not ready)",
  saveAction: "Save",
  resetAction: "Follow Another Me",
  savedNotice: "Saved route for {workload}.",
  saveFailed: "Couldn't save route. Check the selected Computer and try again.",

  // Token-saving preset card.
  presetHeading: "Token-saving preset",
  presetDescription:
    "Route all 9 background workloads to a lower-cost cloud or local (oMLX / Ollama / LM Studio) model in one click, while keeping Another Me on your primary model.",
  presetBadgeActive: "Preset active",
  presetBadgePartial: "{routed}/{total} routed",
  presetBadgeFollowing: "Following Another Me",
  presetComputerLabel: "Computer for token-saving preset",
  presetRuntimeLabel: "Runtime for token-saving preset",
  presetModelLabel: "Target model for token-saving preset",
  presetModelFieldLabel: "Target model",
  presetWorkloadsLabel: "Affected background workloads ({count})",
  presetVoiceExcludedNote:
    "Voice & meeting notes stays unchanged unless configured individually below.",
  presetApplyAction: "Apply to {count} background workloads",
  presetResetAction: "Reset to follow Another Me",
  presetAppliedNotice: "Routed {count} background workloads to {target}.",
  presetNoTargetNotice:
    "No eligible target was found. Select a Computer and Runtime, then try again.",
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
