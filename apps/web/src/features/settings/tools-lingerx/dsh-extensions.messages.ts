import { defineMessages } from "@/i18n/messages";

/**
 * Plain-language messages for DeepSeek Extensions management across
 * Settings -> Extensions -> Tools / MCP / Skills.
 * Strict zero developer jargon rule applies to every entry below.
 */
export const dshExtensionsMessages = defineMessages("deepseekExtensions", {
  // Panel chrome & summary
  panelTitle: "DeepSeek Extensions",
  panelDescription:
    "Manage official built-in extensions, connectors, and optional add-ons for DeepSeek Harness in an isolated environment with automatic safety self-checks.",
  summaryEnvironmentLabel: "Isolated environment",
  summaryReadOnlyProtected: "Read-only protection active",
  summaryReadOnlyUnverified: "Read-only protection unverified",
  summaryVersionLabel: "DeepSeek Harness {version}",
  summaryEnabledCount: "{count} enabled",
  summaryRefreshAction: "Refresh",
  summaryRunSelfCheckAction: "Run safety check",
  summaryCheckingAction: "Checking\u2026",
  summarySelfCheckPassed:
    "Safety check passed ({durationMs} ms). All enabled extensions start cleanly without interrupting replies.",
  summarySelfCheckFailed:
    "Safety check detected a startup issue. Turn off recently added extensions or retry.",

  // Honest states: no computer, offline, loading, error, unsupported, not installed
  noComputerTitle: "No Local Computer connected",
  noComputerDescription:
    "Connect a Local Computer first to manage DeepSeek Harness extensions.",
  goToComputersAction: "Open Computers",
  offlineTitle: "This computer is offline",
  offlineDescription:
    "Cannot read or change DeepSeek extensions while this computer is offline. Reconnect it to manage extensions safely.",
  loadingText: "Reading DeepSeek extension status from this computer\u2026",
  loadFailedTitle: "Could not read DeepSeek extension status",
  loadFailedDescription:
    "LingerX could not confirm which DeepSeek extensions are installed on this computer. Retry before making changes.",
  retryAction: "Retry",
  upgradeRequiredTitle: "Update Local Computer to manage DeepSeek extensions",
  upgradeRequiredDescription:
    "This computer is running an older Local Computer app. Update it to manage DeepSeek built-in extensions, connectors, and safety self-checks here.",
  notInstalledTitle: "DeepSeek Harness is not installed on this computer",
  notInstalledDescription:
    "Install DeepSeek Harness from Settings \u203a Computers first, then return here to enable official extensions or connectors.",
  packageManagerMissingBanner:
    "The local extension installer was not found on this computer. Built-in extensions can still be toggled offline; install the companion tool to download new connectors or advanced add-ons.",

  // Section 1: Official Built-in Extensions
  builtinSectionTitle: "Official built-in extensions",
  builtinSectionDescription:
    "Shipped with DeepSeek Harness and available offline. Every switch runs a quick startup safety check and automatically turns back off if anything breaks.",
  builtinEmpty:
    "No optional built-in extensions were reported by this DeepSeek Harness installation.",

  // Section 2: Official Connectors
  connectorsSectionTitle: "Official connectors",
  connectorsSectionDescription:
    "Connect external collaboration apps on demand. Installing or enabling a connector checks startup health automatically.",
  connectorsEmpty: "No official connectors are listed right now.",
  overlapChannelWarning:
    "LingerX already has an active {service} channel. Enabling both at the same time may cause duplicate replies.",
  overlapAppWarning:
    "LingerX already has {service} connected in Connectors & Webhooks. Keep only one active if you want to avoid duplicate actions.",
  overlapServiceFeishu: "Feishu",
  overlapServiceDingtalk: "DingTalk",
  overlapServiceWecom: "WeCom",
  overlapServiceNotion: "Notion",
  overlapServiceLinear: "Linear",

  // Section 3: Custom / Advanced Extensions & Online Catalog
  advancedSectionTitle: "Advanced extensions",
  advancedSectionDescription:
    "Install third-party or repository extensions by exact identifier, or refresh a signed catalog list.",
  advancedInstalledEmpty: "No third-party extensions installed yet.",
  advancedInstallAction: "Install extension",
  advancedRefreshCatalogAction: "Refresh catalog",
  advancedCatalogUrlLabel: "Catalog address",
  advancedCatalogUrlPlaceholder: "https://example.com/extensions-index.json",
  advancedCatalogRefreshing: "Refreshing\u2026",
  advancedCatalogUpdated: "Catalog updated ({count} items available).",
  advancedCatalogInstallFromList: "Install",

  // Status badges & row controls
  statusEnabled: "Enabled",
  statusDisabled: "Off",
  statusChecking: "Checking\u2026",
  statusRolledBack: "Auto-turned off",
  statusIncompatible: "Incompatible",
  statusNotInstalled: "Available",
  badgeOfficial: "Official",
  badgeExperimental: "Preview",
  badgeVerified: "Verified",
  actionEnable: "Enable",
  actionDisable: "Disable",
  actionInstall: "Install",
  actionInstalling: "Installing\u2026",
  actionUninstall: "Remove",
  actionRemoving: "Removing\u2026",
  toggleAriaLabel: "Toggle {title}",
  rollbackBannerTitle:
    "{title} was automatically turned off after failing the startup safety check",
  rollbackBannerFallback:
    "This extension interfered with assistant startup, so LingerX turned it back off to keep your conversations working.",
  rollbackReasonStdoutPolluted:
    "This extension wrote unexpected output into the assistant communication channel during startup, so LingerX turned it back off.",
  rollbackReasonProbeTimeout:
    "This extension did not finish starting cleanly within the safety check time limit, so LingerX turned it back off.",
  rollbackReasonHandshakeFailed:
    "This extension prevented the assistant from completing its startup handshake, so LingerX turned it back off.",
  rollbackReasonSessionFailed:
    "This extension prevented a test conversation session from opening cleanly, so LingerX turned it back off.",
  rollbackReasonProcessExitFailed:
    "The assistant exited unexpectedly while verifying this extension, so LingerX turned it back off.",
  rollbackReasonBridgeUnverified:
    "Read-only safety protection could not be verified with this extension enabled, so LingerX turned it back off.",
  rollbackReasonStageFailed:
    "Could not prepare the isolated safety check for this extension, so no changes were applied.",

  // Advanced & Catalog Install Confirmation Modal
  installDialogTitle: "Install an advanced DeepSeek extension",
  installDialogDescription:
    "Only install extensions from sources you trust. LingerX checks startup health automatically after installation and keeps your current setup untouched if anything breaks.",
  installMarketDialogTitle: "Confirm catalog extension installation",
  installMarketDialogDescription:
    "Review the verified extension details below before installing it into LingerX\u2019s isolated DeepSeek environment.",
  installMarketPinnedVersionLabel: "Pinned version",
  installMarketPinnedSourceLabel: "Verified source",
  installMarketPinnedRevisionLabel: "Pinned revision",
  installSpecLabel: "Extension identifier or repository link",
  installSpecPlaceholder: "e.g. @org/my-extension@1.2.0 or https://\u2026",
  installSourceLabel: "Source type",
  installSourceRegistry: "Extension registry",
  installSourceRepository: "Code repository (locked version)",
  installSourceMismatchGit:
    "When installing from a code repository, enter the full repository link with a locked version.",
  installSourceMismatchRegistry:
    "When installing from the extension catalog, enter an extension name instead of a repository link.",
  installRiskHeading: "Security notice",
  installRiskBody:
    "Extensions run in the same local environment as the assistant and are not isolated inside the workspace sandbox. They can read local environment settings and perform actions alongside the assistant.",
  installConfirmCheckbox:
    "I understand this extension runs directly alongside the assistant without workspace sandboxing and I trust its source.",
  installDialogConfirmAction: "Install & verify",
  installDialogCancelAction: "Cancel",
  uninstallConfirmTitle: "Remove {title}?",
  uninstallConfirmDescription:
    "Removing this extension deletes it from LingerX\u2019s isolated DeepSeek environment. Your personal external settings remain untouched.",
  uninstallConfirmAction: "Remove extension",

  // Plain-language error messages mapped from structured codes
  errorAirgapBlocked:
    "Air-Gapped Mode is enabled on this computer, so online downloads and catalog refreshes are blocked.",
  errorPackageManagerMissing:
    "The local extension installer is missing on this computer. Install it first before downloading new extensions.",
  errorInvalidSpec:
    "Enter a valid extension identifier or a repository link pinned to an exact version.",
  errorConfirmationRequired:
    "Please confirm the security notice before installing an advanced extension.",
  errorIncompatibleRuntime:
    "This extension requires a different version of DeepSeek Harness than the one installed on this computer.",
  errorUnsupportedPlatform:
    "This extension is not supported on this computer\u2019s operating system.",
  errorManifestInvalid:
    "This extension\u2019s metadata format is not supported by this version of LingerX.",
  errorBuildScriptsBlocked:
    "This extension requires running custom setup scripts during installation, which LingerX strictly blocks for your safety.",
  errorCommitFailed:
    "Could not safely switch to the updated extension environment. Your previous setup was kept unchanged.",
  errorUninstallFailed:
    "Could not finish removing this extension. Your previous setup was kept unchanged.",
  errorExpired:
    "This request expired before the computer could finish applying it. Refresh and try again.",
  errorUpgradeRequired:
    "Update the Local Computer app first to manage DeepSeek extensions on this computer.",
  errorProtectedBundle:
    "Core assistant components cannot be turned off or removed.",
  errorInvalidMarketIndex:
    "The catalog address did not return a valid extension index.",
  errorNotInstalled: "Install this extension before turning it on.",
  errorOffline: "This computer went offline. Reconnect and try again.",
  errorGeneric: "Could not complete the extension action. Please try again.",

  // MCP Integration (Settings -> Extensions -> MCP)
  mcpSectionTitle: "From DeepSeek extensions",
  mcpSectionDescription:
    "Read-only MCP services brought in by enabled DeepSeek extensions on {computer}. Manage or turn off extensions in Tools.",
  mcpManageLink: "Manage DeepSeek Extensions",
  mcpBadgeDeepSeek: "DeepSeek",
  mcpBadgeFromExtension: "From {extension}",
  mcpDuplicateBadge: "Already in LingerX MCP",
  mcpDuplicateHint:
    "This service shares a name or address with a LingerX MCP server. Keep only one enabled if tools appear twice.",
  mcpEmptyHint:
    "No enabled DeepSeek extensions currently provide additional MCP services.",
  mcpLoadError:
    "Could not read DeepSeek extension MCP services from this computer.",

  // Skills Integration (Settings -> Extensions -> Skills)
  skillsSectionTitle: "From DeepSeek extensions",
  skillsSectionDescription:
    "Read-only Skills shipped inside enabled DeepSeek extensions on {computer}.",
  skillsBadgeDeepSeek: "DeepSeek",
  skillsDuplicateBadge: "Already in Skill Library",
  skillsDuplicateHint:
    "A Skill with the same name already exists in LingerX. The assistant avoids loading duplicate copies.",
  skillsManageLink: "Manage DeepSeek Extensions",
  skillsLoadError:
    "Could not read DeepSeek extension Skills from this computer.",
});
