import { defineMessages } from "@/i18n/messages";

export const settingsIaMessages = defineMessages("settingsIaLingerx", {
  // 4-group Settings IA labels & converged sibling navigation
  groupDevicesAndConnections: "Devices & Connections",
  groupRulesPrivacyAndSystem: "Rules, Privacy & System",
  navExtensionsHub: "Extensions Hub",
  siblingNavLabel: "Related settings",
  siblingTabOverview: "Overview",

  // Visual Appearance picker (R17 Revolut benchmark)
  appearanceThemeLightHint: "Warm paper",
  appearanceThemeDarkHint: "Matte graphite",
  appearanceThemeBlackHint: "Pure OLED",
  appearanceThemeSystemHint: "Match device",

  // Everyday Mode plain-human voice & hub search copy (#2165 P1-5)
  everydayVoiceBarReady: "Local voice ready",
  everydayVoiceBarActive: "{count} active voice sessions",
  everydayVoiceBarLoading: "Preparing local voice\u2026",
  everydayVoiceBarError: "Local voice needs attention",
  everydayHubFormatNote:
    "Showing compatible local models sized for this computer.",

  // Extensions Hub (R09 Front + R10 Perplexity benchmarks)
  extensionsHubTitle: "Extensions",
  extensionsHubHeroTitle: "Connect tools, skills, and apps in one place",
  extensionsHubHeroSubtitle:
    "Manage configured MCP servers, Skills, Plugins, local Tools, and Connected Apps for every Agent.",
  extensionsHubHeroSummary: "{count} configured",
  extensionsHubTabsLabel: "Extensions sections",
  extensionsTabEnabled: "Enabled",
  extensionsTabDiscover: "Discover",
  extensionsTabMcp: "MCP",
  extensionsTabSkills: "Skills",
  extensionsTabPlugins: "Plugins",
  extensionsTabTools: "Tools",
  extensionsTabConnectedApps: "Connected Apps",
  extensionsSearchPlaceholder: "Filter extensions\u2026",
  extensionsSearchLabel: "Filter extensions",
  extensionsEnabledEmptyTitle: "No extensions configured yet",
  extensionsEnabledEmptyBody:
    "Explore Discover to connect MCP servers, Skills, local Tools, or third-party apps.",
  extensionsEnabledBrowseDiscover: "Browse Discover",
  extensionsFilterEmptyTitle: "No matching extensions",
  extensionsFilterEmptyBody:
    "Try a different keyword or clear the filter to view all extension categories.",
  extensionsFilterClear: "Clear filter",
  extensionsCategoryMcpTitle: "Workspace MCP servers",
  extensionsCategoryMcpBody:
    "Manage shared and per-Agent Model Context Protocol servers.",
  extensionsCategorySkillsTitle: "Workspace Skills",
  extensionsCategorySkillsBody:
    "Upload, assign, and version reusable instruction packages for your Agents.",
  extensionsCategoryPluginsTitle: "Installed Plugins",
  extensionsCategoryPluginsBody:
    "Install and configure local computer plugin bundles, channels, and connectors.",
  extensionsCategoryToolsTitle: "Local Tools",
  extensionsCategoryToolsBody:
    "Configure Knowledge Vaults, Shared CLI Tools, Credential Vault, and built-in utilities.",
  extensionsCategoryAppsTitle: "Connected Apps",
  extensionsCategoryAppsBody:
    "Authorize GitHub, Linear, Notion, Gmail, Calendar, and web search backends.",
  extensionsManageAction: "Manage",
  extensionsOpenAction: "Open",
  extensionsCountConfigured: "{count} configured",
  extensionsCountInstalled: "{count} installed",
  extensionsCountAvailable: "{count} available",
  extensionsCountConnected: "{count} connected",
  extensionsStatusUnavailable: "Unavailable",
  extensionsStatusLoadError:
    "Some extension counts could not be loaded right now.",
  extensionsRetryAction: "Try again",
  extensionsTabErrorTitle: "This extensions section could not be loaded",
  extensionsTabErrorBody:
    "Retry loading this section or switch to another tab while the rest of Settings stays available.",
  extensionsDiscoverHeading: "Explore by workflow",
  extensionsDiscoverSubheading:
    "Pick a category to add integrations, reusable Skills, or local workspace tools.",
  extensionsDiscoverCardKnowledgeTitle: "Knowledge & Vaults",
  extensionsDiscoverCardKnowledgeBody:
    "Mount Obsidian vaults, local folders, and automatic document indexing.",
  extensionsDiscoverCardKnowledgeCta: "Open Vaults",
  extensionsDiscoverCardDeveloperTitle: "MCP & CLI Tools",
  extensionsDiscoverCardDeveloperBody:
    "Attach shared Model Context Protocol servers and computer-wide CLI tools.",
  extensionsDiscoverCardDeveloperCta: "Configure MCP",
  extensionsDiscoverCardAppsTitle: "Connected Apps & Search",
  extensionsDiscoverCardAppsBody:
    "Authorize GitHub, Linear, Notion, Gmail, Calendar, and web search backends.",
  extensionsDiscoverCardAppsCta: "Browse Apps",
  extensionsDiscoverCardSkillsTitle: "Skills & Plugins",
  extensionsDiscoverCardSkillsBody:
    "Package repeatable checklists and local plugins for your Agents.",
  extensionsDiscoverCardSkillsCta: "Explore Skills",
  extensionsLoadingTab: "Loading extensions section\u2026",
});
