import { defineMessages } from "@/i18n/messages";

export const settingsToolsMessages = defineMessages("settingsToolsMenu", {
  // Primary sidebar flat group headers & new extension items
  groupExtensions: "Extensions",
  groupDevicesAndChannels: "Devices & Channels",
  groupPreferencesAndPrivacy: "Preferences & Privacy",
  groupSystemAndData: "System & Data",
  navMcp: "MCP",
  navTools: "Tools",

  // Tools secondary navigation chrome
  toolsSubnavLabel: "Tool categories",
  toolsSubnavHeading: "Tools",
  toolsSearchBreadcrumb: "Tools \u203a {tool}",
  loadingToolPanel: "Loading tool settings",
  openFullPage: "Open full page",
  selectComputerHint:
    "Choose a Local Computer to inspect or adjust its tool configuration.",
  noComputersConnected:
    "No Local Computers connected yet. Connect a computer to manage local tool capabilities.",
  goToComputers: "Manage Computers",

  // 7 real Tool categories
  toolComputerUse: "Computer use",
  toolComputerUseDescription:
    "Manage macOS permissions, allowed desktop apps, Point & Chat, and live session takeover.",
  toolBrowser: "Browser",
  toolBrowserDescription:
    "Connect Chrome via the LingerX extension, use isolated browsing, and manage signed-in site authorizations.",
  toolWebSearch: "Web search",
  toolWebSearchDescription:
    "Configure search provider API keys, default search backend, local free fallback engines, and webpage reading.",
  toolKnowledgeVaults: "Knowledge Vaults",
  toolKnowledgeVaultsDescription:
    "Mount local folders or Obsidian vaults, monitor index health, and review built-in document extraction.",
  toolUiWidgets: "Interface widgets",
  toolUiWidgetsDescription:
    "Manage Live Panels, pinned cards, HUD Island, and preview interface widget capabilities.",
  toolConnectors: "Connectors & Webhooks",
  toolConnectorsDescription:
    "Manage third-party OAuth integrations, Direct Google OAuth, provider keys, and inbound webhooks.",
  toolCliTools: "Shared CLI Tools",
  toolCliToolsDescription:
    "Install once on this computer\u2014every assistant can use them without per-assistant setup.",
  toolCredentialVault: "Credential Vault",
  toolCredentialVaultDescription:
    "Store encrypted login credentials in your local keychain for safe tool sign-ins.",
  toolDeepSeekExtensions: "DeepSeek Extensions",
  toolDeepSeekExtensionsDescription:
    "Manage official built-in extensions, connectors, and safety self-checks for DeepSeek Harness.",

  // Extensions -> MCP page
  mcpPageTitle: "MCP",
  mcpPageDescription:
    "Manage Model Context Protocol servers shared across your workspace or attached to individual Agents.",
  mcpTabsLabel: "MCP management views",
  mcpTabShared: "Workspace shared",
  mcpTabByAgent: "By Agent",
  mcpSharedSectionTitle: "Shared MCP servers",
  mcpSharedSectionDescription:
    "Agents with shared MCP inheritance enabled automatically receive these servers.",
  mcpSharedEmpty: "No workspace-shared MCP servers configured yet.",
  mcpSharedEmptyHint:
    "Add an HTTP, SSE, or controlled Stdio MCP server here so multiple Agents can reuse it.",
  mcpAddServer: "Add server",
  mcpCancelAdd: "Cancel",
  mcpCreateServer: "Add MCP server",
  mcpCreatingServer: "Adding\u2026",
  mcpDeleteAction: "Delete server",
  mcpDeletingAction: "Deleting\u2026",
  mcpDeleteConfirmTitle: "Delete shared MCP server?",
  mcpDeleteConfirmDescription:
    "Deleting {name} immediately revokes active proxy routes for every Agent inheriting it.",
  mcpEnterpriseDisabledBanner:
    "Your organization security policy currently disables external MCP servers. Contact an organization administrator to change this setting.",
  mcpEnterpriseAllowlistBanner:
    "Your organization restricts external MCP servers to: {patterns}",
  mcpAgentSelectorLabel: "Select Agent",
  mcpAgentSectionDescription:
    "Configure per-Agent MCP servers and choose whether this Agent inherits workspace-shared servers.",
  mcpNoAgents: "No active Agents available in this workspace.",
  mcpManageAllLink: "All MCP",
  mcpHeaderAuthConfigured: "Auth configured",
  mcpLoading: "Loading MCP servers\u2026",
  mcpLoadFailed: "Could not load shared MCP servers.",
  mcpNameLabel: "Server name",
  mcpNamePlaceholder: "e.g. github-mcp",
  mcpNameRequired: "Enter a server name.",
  mcpNameInvalidFormat:
    "Server name must start with a letter or digit and use only letters, digits, hyphens, or underscores (1-64 chars).",
  mcpNameReserved: "This server name is reserved. Choose a different name.",
  mcpNameNotAllowlisted:
    "Your organization policy only allows these MCP server names: {patterns}",
  mcpTransportLabel: "Transport",
  mcpTransportStreamableHttp: "Streamable HTTP",
  mcpTransportSse: "SSE",
  mcpTransportStdio: "Stdio (local)",
  mcpUrlLabel: "Server URL",
  mcpUrlPlaceholder: "https://mcp.example.com/mcp",
  mcpUrlRequired: "Enter a valid HTTPS server URL.",
  mcpUrlHttpsRequired: "External MCP server URLs must use https://.",
  mcpUrlInvalidSyntax: "Enter a valid HTTPS URL without spaces or backslashes.",
  mcpUrlUserinfoOrFragment:
    "Server URLs must not include username/password credentials or #fragments.",
  mcpUrlSecretInQuery:
    "Do not place tokens or API keys in URL query parameters. Use the Bearer token field instead.",
  mcpUrlQueryNotice:
    "Tip: avoid putting API keys or tokens in URL query parameters; enter credentials in the Bearer token field instead.",
  mcpBearerTokenLabel: "Bearer token (optional)",
  mcpBearerTokenPlaceholder: "Paste token if the server requires Bearer auth",
  mcpSecretPlacementNotice:
    "Store API keys and tokens in encrypted headers or the Bearer token field, never in URL query strings or CLI arguments.",
  mcpCommandLabel: "Executable command",
  mcpCommandRequired: "Choose a command.",
  mcpArgsLabel: "Arguments (optional)",
  mcpArgsPlaceholder: "e.g. mcp-server-fetch",
  mcpArgsAddButton: "Add argument",
  mcpArgsRemoveButton: "Remove argument {index}",
  mcpArgsEmptyHint:
    "Add one CLI argument per row so spaces and paths stay intact.",
  mcpArgsSecretWarning:
    "Avoid passing API keys or tokens in CLI arguments; use encrypted environment variables or headers instead.",
  mcpArgsRedactedCount: "{count} args hidden",
  mcpUrlQueryRedactedBadge: "Query hidden",
  mcpReadOnlyAdminNotice:
    "Only organization administrators can add or remove workspace-shared MCP servers.",
  mcpPermissionsErrorNotice:
    "Could not verify workspace permissions or security policy. Shared MCP changes are temporarily read-only.",
  mcpRowBlockedByPolicy: "Blocked by organization policy",
  mcpAgentsLoading: "Loading workspace Agents\u2026",
  mcpAgentsLoadFailed: "Could not load workspace Agents.",
  mcpServerCount: "{count} shared",

  // Tool -> Computer Use
  computerUseModuleTitle: "Computer automation module",
  computerUseModuleDescription:
    "Enable or suspend local desktop control capabilities across this workspace.",
  computerUsePermissionsTitle: "System permissions",
  computerUsePermissionsDescription:
    "Screen Recording, Accessibility, and Computer Use driver permissions for this computer.",
  computerUsePermissionsManage: "Manage macOS permissions",
  computerUsePermissionsNonMac:
    "macOS system permission checks apply only to Mac computers. Windows and Linux manage desktop permissions directly in the OS.",
  computerUsePermissionsOffline:
    "This computer is offline. Bring it online to inspect or grant system permissions.",
  computerUsePermissionsAllSet: "All permissions granted",
  computerUsePermissionsAttention: "{count} permissions need attention",
  computerUsePermissionsRelaunch: "Relaunch required",
  computerUseAppGrantsTitle: "Allowed desktop apps",
  computerUseAppGrantsDescription:
    "Desktop applications that Agents are persistently allowed to control on this computer.",
  computerUseAppGrantsEmpty:
    "No desktop apps have persistent grants on this computer yet.",
  computerUseComputersLoading: "Loading connected computers\u2026",
  computerUseComputersLoadFailed: "Could not load connected computers.",
  computerUsePermissionsLoading: "Checking macOS permissions\u2026",
  computerUsePermissionsLoadFailed: "Could not check macOS permissions.",
  computerUseAppGrantsLoading: "Loading allowed desktop apps\u2026",
  computerUseAppGrantsOffline:
    "This computer is offline. Bring it online to view or revoke allowed desktop apps.",
  computerUseSessionsTitle: "Live sessions & takeover",
  computerUsePointChatTitle: "Point & Chat",
  computerUsePointChatWebNote:
    "Point & Chat global screen selection is available in the LingerX Desktop app.",
  computerUsePointChatRemoteNote:
    "Point & Chat controls apply only to this local computer. Switch back to this computer to change Point & Chat settings.",
  computerUsePointChatLoading: "Checking which computer is selected\u2026",
  computerUsePointChatUnavailableError:
    "Point & Chat controls are unavailable until connected computers finish loading.",
  computerUseSwitchToThisComputer: "Switch to this computer",

  // Tool -> Browser
  browserConnectionSectionTitle: "Chrome & isolated browser",
  browserConnectionSectionDescription:
    "Connect your Chrome profile via the LingerX extension or browse inside an isolated profile.",
  browserSiteAuthSectionTitle: "Signed-in website authorizations",
  browserSiteAuthSectionDescription:
    "Websites where Agents are allowed to read pages using your signed-in local browser.",
  browserSiteAuthLoading: "Loading website authorizations\u2026",
  browserSiteAuthLoadFailed: "Could not load website authorizations.",
  browserSiteAuthEmpty: "No active website authorizations.",
  browserSiteAuthEmptyHint:
    "When you approve an Agent to read a signed-in page, the authorization appears here so you can inspect or revoke it anytime.",
  browserSiteAuthScopeAlways: "Persistent",
  browserSiteAuthScopeOnce: "Temporary (1h)",
  browserSiteAuthForAgent: "Authorized for {agent}",
  browserSiteAuthRevoke: "Revoke",
  browserSiteAuthRevoking: "Revoking\u2026",
  browserSiteAuthRevokeTitle: "Revoke access to {domain}?",
  browserSiteAuthRevokeDescription:
    "{agent} will no longer be able to read signed-in pages on {domain} without asking again.",
  browserSiteAuthRevokeFailed:
    "Could not revoke website authorization. Try again.",

  // Tool -> Web Search
  webSearchProvidersTitle: "Search provider API keys",
  webSearchProvidersDescription:
    "Configure keyed search providers, inspect live quota, and choose your default search engine.",
  webSearchLocalTitle: "Local & free fallback search",
  webSearchLocalDescription:
    "Run local anonymous searches across selected engines when no keyed provider is available.",
  webSearchLocalEnableLabel: "Enable local fallback search",
  webSearchLocalEnableDescription:
    "Search anonymously from your local computer without requiring paid API keys.",
  webSearchLocalEnginesLabel: "Local browser engines",
  webSearchLocalEnginesHint: "Select at least one engine (up to {max}).",
  webSearchLocalFreeSourcesLabel: "Built-in keyless parallel sources",
  webSearchLocalFreeSourcesHint:
    "Optional keyless sources queried alongside local browser engines.",
  webSearchLocalLimitLabel: "Merged result limit",
  webSearchLocalLimitDescription:
    "Default merged results returned per search (1 to 20).",
  webSearchLocalSave: "Save preferences",
  webSearchLocalSaving: "Saving\u2026",
  webSearchLocalSaved: "Local search preferences saved.",
  webSearchLocalSaveFailed: "Could not save local search preferences.",
  webSearchLocalReadOnlyHint:
    "Only organization administrators can modify local fallback search settings in Enterprise mode.",
  webSearchPermissionsErrorNotice:
    "Could not verify workspace permissions or security policy. Web search settings are temporarily read-only.",
  webSearchReadingTitle: "Public webpage reading",
  webSearchReadingDescription:
    "Control how Agents read public webpages that cannot be fetched directly from your computer.",
  webSearchAllowProviderOpenLabel: "Allow connected provider fallback",
  webSearchAllowProviderOpenDescription:
    "Deployment-wide setting (deployment owner in self-hosted mode; organization admins in Enterprise mode). Applies only to public URLs that fail local direct fetch (Firecrawl, Tavily, or Exa). Private and intranet addresses are never sent.",
  webSearchAllowProviderOpenReadOnlyHint:
    "This deployment-wide setting can only be changed by an organization administrator when web search is permitted by policy.",
  webSearchAllowProviderOpenConfirmTitle:
    "Allow third-party webpage reading fallback?",
  webSearchAllowProviderOpenConfirmDescription:
    "When local direct fetch fails, public webpage URLs across this deployment may be sent to connected search providers (Firecrawl, Tavily, or Exa) to extract content. Private and intranet addresses are never sent.",
  webSearchAllowProviderOpenConfirmAction: "Enable fallback",
  webSearchReadingSaveFailed: "Could not update webpage reading setting.",
  webSearchReadingRefreshFailed:
    "Saved, but refreshing the latest state failed. Retry to sync.",
  webSearchEngineGoogle: "Google",
  webSearchEngineBing: "Bing",
  webSearchEngineBaidu: "Baidu",
  webSearchEngineBraveWeb: "Brave Web",
  webSearchEngineSogou: "Sogou",
  webSearchEngineYahoo: "Yahoo",
  webSearchEngineYandex: "Yandex",
  webSearchFreeDuckDuckGo: "DuckDuckGo",
  webSearchFreeYou: "You.com",

  // Tool -> Knowledge Vaults
  knowledgeDocFormatsTitle: "Built-in automatic document extraction",
  knowledgeDocFormatsDescription:
    "LingerX automatically extracts text from PDF text layers, Office files (.docx, .xlsx, .pptx), Markdown, HTML, email, SVG, and archive packages with no external parser keys required. Image-only scanned PDFs do not use OCR.",

  // Tool -> Interface Widgets
  uiWidgetsSummaryTitle: "Live Panels & Pinned Cards",
  uiWidgetsSummaryDescription:
    "Create persistent interactive widgets, pin HTML cards from chat, or tear them off into floating desktop windows.",
  uiWidgetsCountSummary: "{count} pinned cards & live panels",
  uiWidgetsOpenWall: "Open Live Panels",
  uiWidgetsSwitchesTitle: "Interface widget capabilities",
  uiWidgetsSwitchesDescription:
    "Synchronized in real time with Core Modules and Experimental features.",
  uiWidgetsSimpleModePreviewHint:
    "Preview features stay off while in Simple Mode. Switch to Expert Mode to activate them.",
  uiWidgetsBadgePreview: "Preview",
  uiWidgetsBadgeCore: "Core module",

  // Tool -> Connectors & Webhooks
  connectorsSummaryTitle: "Connected third-party apps",
  connectorsSummaryDescription:
    "Manage OAuth integrations across Gmail, Calendar, GitHub, Linear, Slack, Notion, and more.",
  connectorsConnectedCount: "{count} connected",
  connectorsOpenCatalog: "Open Connectors catalog",
  connectorsProviderKeyTitle: "Connector provider API key",
  connectorsDirectGoogleTitle: "Direct Google OAuth",
  connectorsWebhooksTitle: "Inbound Webhooks",
  connectorsWebhooksDescription:
    "Receive signed external webhook events and route them directly into Rooms or Agents.",
  connectorsModuleDisabledTitle: "External Connectors is turned off",
  connectorsModuleDisabledDescription:
    "Turn on External Connectors to manage third-party OAuth integrations, Direct Google OAuth, API keys, and inbound webhooks.",
  connectorsModuleEnableAction: "Enable External Connectors",
  connectorsModuleManageAction: "Open Core Modules",
  connectorsCliToolsCrossLinkTitle:
    "Want every assistant to use GitHub or Linear native commands?",
  connectorsCliToolsCrossLinkDescription:
    "Install shared command-line tools once on this computer so all assistants can call them directly.",
  connectorsCliToolsCrossLinkAction: "Shared CLI Tools",

  // Tool -> Credential Vault
  credentialVaultWebNoteTitle: "Desktop-only local keychain",
  credentialVaultWebNoteDescription:
    "Local Credential Vault stores encrypted secrets in your OS keychain via the LingerX Desktop app. Open LingerX Desktop to add or manage vault entries.",
});
