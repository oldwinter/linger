import { defineMessages } from "@/i18n/messages";

/**
 * Declarative .linger-agent.zip Agent package export & import flows, including
 * secret-scan hard blocking findings and dry-run import plan preview.
 */
export const agentPackageMessages = defineMessages("agentPackage", {
  exportButton: "Export Package (.linger-agent.zip)",
  importButton: "Import Package",
  importPackageButton: "Import Package (.linger-agent.zip)",
  exportHeading: "Export Agent Package (.linger-agent.zip)",
  exportSubtitle:
    "Scans every exported file for credentials and refuses to emit an archive if any secret is detected.",
  importHeading: "Import Agent Package (.linger-agent.zip)",
  importSubtitle:
    "Validates archive safety and previews everything that will be imported or stripped before creating an Agent.",
  backToTemplates: "Back to templates",
  selectAgentLabel: "Agent to export",
  loadingAgents: "Loading Sponsor-owned Agents…",
  loadAgentsError: "Could not load Agents for export.",
  noExportableAgents: "No Sponsor-owned Agents are available to export yet.",
  includeMemory: "Include curated working memory (MEMORY.md)",
  includeSkills: "Include bound Skill packages",
  includeSchedules: "Include schedules (always forced disabled)",
  includeMcp:
    "Include non-secret HTTP/SSE MCP endpoints (stdio & secrets stripped)",
  exportAction: "Scan & Export .linger-agent.zip",
  exportingAction: "Scanning & exporting…",
  exportSuccess: "Exported {filename} safely (no secrets detected).",
  blockedExportTitle: "Export blocked by secret scanner",
  blockedImportTitle: "Import blocked by secret scanner",
  blockedDescription:
    "Potential credentials were detected. Remove them before packaging or importing. Secret values are never displayed.",
  findingLocation: "{file} · line {line}, col {column} · {rule}",
  chooseFileLabel: "Choose .linger-agent.zip file",
  selectedFileLabel: "Selected file: {filename}",
  nameOverrideLabel: "Agent name override (optional)",
  nameOverridePlaceholder: "Keep package name",
  importMemoryOption: "Import curated working memory (MEMORY.md)",
  importMcpOption: "Register non-secret HTTP/SSE MCP endpoints",
  previewAction: "Validate & Preview",
  previewingAction: "Validating archive…",
  confirmImportAction: "Confirm Import",
  importingAction: "Importing Agent…",
  planComesHeading: "Will import",
  planStrippedHeading: "Stripped for safety",
  planConnectorsHeading: "Required connectors",
  planWarningsHeading: "Safety notices",
  planMetaSummary:
    "Schema {version} · {skills} skills · {schedules} disabled schedules · {mcps} HTTP MCP endpoints",
  importSuccess:
    "Imported {name} successfully (all imported schedules start disabled).",
  runtimeReadyHint:
    "Confirmed import uses your selected Computer, Runtime, and Model.",
  runtimeMissingHint:
    "Select a Computer, Runtime, and Model in the dialog to confirm import (preview works anytime).",
  genericError:
    "Package operation failed. Please check the archive and try again.",
  // v1.1 blind-box export metadata
  blindBoxExportToggle: "Blind-box trial card (optional, v1.1)",
  taglineLabel: "One-line tagline",
  taglinePlaceholder: "e.g. Sharp PR reviewer focused on race conditions",
  demoPromptsLabel: "Starter trial prompts (up to 3)",
  demoPromptPlaceholder: "Starter question {index}",
  // Drop zone & blind-box identity card
  dropArchiveHint: "Drop a .linger-agent.zip archive here or pick a file",
  blindBoxCardEyebrow: "Blind-box preview card",
  blindBoxStarterHeading: "Try one starter question",
  trySandboxAction: "Try 3 turns",
  trySandboxHint:
    "Stateless interview before import: zero history saved, zero tools, zero personal data.",
  // 3-turn stateless sandbox trial modal
  trialDialogTitle: "Try {name} (sandbox)",
  trialDialogTitleFallback: "Blind-box Agent trial",
  trialDialogSubtitle:
    "Chat up to 3 turns in memory before deciding whether to import this Agent.",
  trialTurnCounter: "{used} / {max} turns used",
  trialTurnsRemaining: "{remaining} left",
  trialTurnLimitBadge: "Trial complete ({used} / {max})",
  guaranteeZeroPersistence: "No history saved",
  guaranteeZeroTools: "No tools or MCP",
  guaranteeZeroPersonalData: "No personal data",
  trialEmptyTitle: "Ask a quick interview question",
  trialEmptyBody:
    "Pick a starter prompt below or write your own. This preview runs only against the package SOUL.md with zero workspace access.",
  trialDefaultPrompt1: "Introduce how you work in two sentences.",
  trialDefaultPrompt2: "What questions do you ask before starting a task?",
  trialDefaultPrompt3: "Give a short example of your output style.",
  trialRoleUser: "You",
  trialInputLabel: "Trial message",
  trialInputPlaceholder: "Ask something to test tone and approach…",
  trialInputCompletePlaceholder:
    "All 3 trial turns are used. Import this Agent or reset to start fresh.",
  trialSendAction: "Send",
  trialSendingAction: "Thinking…",
  trialDiscardAction: "Discard & close",
  trialResetAction: "Start over",
  trialHireAction: "Import this Agent",
  trialHireDisabledHint:
    "Choose a Computer, Runtime, and Model in the dialog to enable import.",
  trialNothingSavedNote: "Closing discards this transcript immediately.",
  trialCompleteBanner:
    "You have finished all 3 sandbox turns. Import this Agent to keep working together, or close to discard everything.",
  trialErrorTurnLimit:
    "All 3 sandbox turns are used. Start over for a fresh trial or import this Agent.",
  trialErrorTooLarge:
    "This archive exceeds the maximum size for sandbox trial.",
  trialErrorRateLimited:
    "Sandbox preview is busy (at most 2 concurrent trials). Wait a moment and retry.",
  trialErrorUnavailable:
    "Local sandbox preview runtime is not running right now. You can still validate and import the package.",
  trialErrorForbidden:
    "Only the local host owner can run sandbox trial inference.",
  trialErrorGeneric:
    "Could not get a sandbox reply. Your message was kept so you can retry.",
});
