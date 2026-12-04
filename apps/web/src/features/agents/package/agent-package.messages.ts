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
});
