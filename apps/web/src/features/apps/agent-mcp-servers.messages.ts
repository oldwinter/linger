import { defineMessages } from "@/i18n/messages";

/**
 * Per-Agent external MCP server management panel rendered inside the
 * Agent Connectors tab.
 */
export const agentMcpServerMessages = defineMessages("agentMcpServers", {
  sectionTitle: "External MCP servers",
  sectionDescription:
    "Connect external HTTP/SSE or controlled local Stdio MCP servers. Credentials are encrypted at rest and injected only inside the local proxy.",
  loading: "Loading MCP servers...",
  empty: "No external MCP servers configured for this Agent.",
  addServer: "Add MCP server",
  cancelAdd: "Cancel",
  inheritSharedLabel: "Inherit shared workspace MCP servers",
  inheritSharedHint:
    "Also make tenant-wide shared MCP servers available to this Agent.",
  sharedBadge: "Shared",
  authConfigured: "Auth configured",
  enabled: "Enabled",
  disabled: "Disabled",
  enableServer: "Enable {name}",
  disableServer: "Disable {name}",
  removeServer: "Remove {name}",
  remove: "Remove",
  removeConfirmTitle: "Remove MCP server “{name}”?",
  removeConfirmDescription:
    "Removing “{name}” permanently deletes its command, endpoint URL, and saved credentials for this Agent.",
  removeConfirmAction: "Remove server",
  removeFailed: "Could not remove the MCP server. Try again.",
  nameLabel: "Server name",
  namePlaceholder: "e.g. github-tools",
  transportLabel: "Transport",
  transportStreamableHttp: "Streamable HTTP",
  transportSse: "SSE",
  transportStdio: "Stdio (allowlisted)",
  transportCustom: "Other ({transport})",
  transportUnknown: "Unknown transport",
  urlLabel: "HTTPS endpoint URL",
  urlPlaceholder: "https://mcp.example.com/v1",
  bearerTokenLabel: "Bearer token (optional, write-only)",
  bearerTokenPlaceholder: "Never read back after saving",
  headerNameLabel: "Custom header name (optional)",
  headerNamePlaceholder: "X-API-Key",
  headerValueLabel: "Custom header value",
  commandLabel: "Allowed command",
  argsLabel: "Arguments (space-separated, optional)",
  argsPlaceholder: "e.g. -y @modelcontextprotocol/server-memory",
  saveServer: "Save server",
  savingServer: "Saving...",
  secretNotice:
    "Secret headers are encrypted at rest and never exposed to the Agent process or read back in plain text.",
  nameRequired: "Enter a server name.",
  urlRequired: "Enter an HTTPS endpoint URL.",
  commandRequired: "Choose a command.",
});
