import { defineMessages } from "@/i18n/messages";

export const unifiedGatewayMessages = defineMessages("unifiedGateway", {
  navLabel: "Unified Gateway",
  networkActivitySource: "Unified Gateway",
  pageTitle: "Unified Gateway",
  pageHint:
    "Expose installed local models over one local HTTP API compatible with OpenAI Chat, OpenAI Responses, and Anthropic Messages clients without sending data to the cloud.",
  statusStopped: "Stopped",
  statusRunning: "Running",
  statusActiveRequests: {
    one: "1 active",
    other: "{count} active",
  },
  actionStart: "Start",
  actionStop: "Stop",
  actionStarting: "Starting…",
  actionStopping: "Stopping…",
  desktopRequiredTitle: "Available in LingerX Desktop",
  desktopRequiredDescription:
    "Unified Gateway runs inside the local computer daemon and is controlled from the LingerX Desktop app.",
  daemonOfflineTitle: "Local Computer Daemon is offline",
  daemonOfflineDescription:
    "Start or reconnect the Local Computer Daemon to manage the Unified Gateway and serve local models.",
  sectionLocalAccess: "Local Access",
  sectionLocalAccessHint:
    "Connect external apps on this machine using any supported API format below.",
  apiDocsButton: "API Docs",
  endpointBaseLabel: "Base URL",
  endpointOpenAILabel: "OpenAI",
  endpointResponsesLabel: "OpenAI Responses",
  endpointAnthropicLabel: "Anthropic",
  copyAction: "Copy",
  copiedAction: "Copied",
  copyFailedToast: "Could not copy to clipboard.",
  sectionModels: "Models",
  modelsExposedSummary: "{exposed} of {total} exposed",
  modelsSearchPlaceholder: "Search models…",
  modelsSearchAria: "Search installed local models",
  modelsEmptyTitle: "No local models installed",
  modelsEmptyDescription:
    "Install a local model first so external clients can call it through the Unified Gateway.",
  modelsEmptyAction: "Go to Local Models",
  modelsNoMatchTitle: "No matching models",
  modelsNoMatchClear: "Clear search",
  modelStateLoaded: "Loaded",
  modelStateLoading: "Loading",
  modelStateStandby: "Standby · wakes on demand",
  modelCapabilityChat: "Chat",
  modelCapabilityVision: "Vision",
  modelCapabilityReasoning: "Reasoning",
  modelSlots: {
    one: "1 slot",
    other: "{count} slots",
  },
  modelCopyIdAria: "Copy model ID {id}",
  modelExposeAria: "Expose {name} via Unified Gateway",
  sectionLanAccess: "LAN Access",
  sectionLanAccessHint:
    "Allow devices on the same private network to call your local models.",
  lanSharingLabel: "LAN Sharing",
  lanSharingDescription:
    "Listen on private IPv4 local network interfaces. API key authentication is enforced automatically and only RFC1918 and Tailscale peers are accepted.",
  lanAirgapBadge: "Paused by Air-Gapped Mode",
  lanAirgapTitle: "Paused by Air-Gapped Mode (localhost only)",
  lanAirgapDescription:
    "LAN sharing is temporarily paused while Air-Gapped Mode is active. Localhost access on 127.0.0.1 remains available, and LAN sharing restores automatically when you exit Air-Gapped Mode.",
  lanUrlsLabel: "LAN Base URLs",
  lanNoInterfaceFound:
    "No active private physical LAN interface was detected. Connect to a local Wi-Fi or Ethernet network to share.",
  lanWaitingGatewayStart:
    "Start the Unified Gateway to bind private LAN addresses and accept LAN requests.",
  lanPlaintextWarning:
    "LAN traffic uses unencrypted HTTP inside your private network. Keep your API key secret and enable LAN Sharing only on networks you trust.",
  sectionAdvanced: "Advanced Settings",
  advancedSummaryAuthRequired: "Port {port} · API key required",
  advancedSummaryLocalhostOpen: "Port {port} · Localhost key optional",
  portLabel: "Port",
  portDescription:
    "Local TCP port for the Unified Gateway listener (1024–65535). Default is 23333.",
  portInputAria: "Unified Gateway port",
  portSave: "Save",
  portSavedToast: "Gateway port updated to {port}.",
  portInvalidRange: "Enter a port between 1024 and 65535.",
  portInUseError:
    "Port {port} is already in use by another process. Choose a different port and try again.",
  apiKeyLabel: "API Key",
  apiKeyDescription:
    "Sent via Authorization: Bearer YOUR_KEY or x-api-key: YOUR_KEY. Stored locally with 0600 permissions and redacted from diagnostics.",
  apiKeyShowAria: "Show API key",
  apiKeyHideAria: "Hide API key",
  apiKeyCopyAria: "Copy API key",
  apiKeyResetButton: "Reset",
  apiKeyCopiedToast: "API key copied.",
  apiKeyRotatedToast: "API key reset. Update connected external clients.",
  apiKeyResetDialogTitle: "Reset Unified Gateway API key?",
  apiKeyResetDialogDescription:
    "A new random sk-lx key will be generated immediately. Existing clients using the previous key will receive 401 Unauthorized until updated.",
  apiKeyResetDialogConfirm: "Reset key",
  allowUnauthLabel: "Allow unauthenticated localhost",
  allowUnauthDescription:
    "Skip API key checks for requests originating from 127.0.0.1 on this machine only.",
  allowUnauthLockedBadge: "Locked by LAN Sharing",
  allowUnauthLockedHint:
    "Authentication is mandatory whenever LAN Sharing is enabled and cannot be turned off.",
  autoLoadIdleLabel: "Auto-load standby models on demand",
  autoLoadIdleDescription:
    "Automatically cold-start an exposed standby model when an external client requests it.",
  networkActivityLink: "View calls in Network Activity",
  requestsSummary: {
    one: "1 request handled",
    other: "{count} requests handled",
  },
  docsDialogTitle: "Unified Gateway API Docs",
  docsDialogDescription:
    "Ready-to-use client configurations for your local Unified Gateway on port {port}.",
  docsEndpointsHeading: "Supported Endpoints",
  docsPresetHeading: "Client Presets",
  docsIncludeRealKey: "Fill real API key",
  docsHideRealKey: "Use placeholder key",
  docsRevealKeyNotice:
    "Your live API key is shown below. Mask it before sharing screenshots.",
  docsLocalhostOpenNotice:
    "Unauthenticated localhost is enabled, so any placeholder key works from this machine.",
  docsCopySnippet: "Copy snippet",
  docsModelHint: "Using model ID: {model}",
  docsAuthHeaderNote:
    "Authenticate with either Authorization: Bearer YOUR_KEY or x-api-key: YOUR_KEY. Remote image URLs are rejected — pass base64 data URIs for vision inputs.",
  presetClaudeCode: "Claude Code",
  presetCodexCli: "Codex CLI",
  presetCursor: "Cursor",
  presetCherryStudio: "Cherry Studio",
  presetOpenAISdk: "OpenAI SDK",
  presetAnthropicSdk: "Anthropic SDK",
  presetCurl: "curl",
  presetCodexShellComment: "In your shell:",
  presetCursorHeader: "Cursor Settings -> Models -> OpenAI API Key:",
  presetCursorBaseUrl: "Override OpenAI Base URL",
  presetCursorApiKey: "OpenAI API Key",
  presetCursorModel: "Custom Model Name",
  presetCherryHeader:
    "Cherry Studio -> Settings -> Model Providers -> Add OpenAI-Compatible:",
  presetCherryHost: "API Host",
  presetCherryKey: "API Key",
  presetCherryModels: "Models",
  presetCherryManageHint: "Fetch from {url} or add {model} manually",
  presetSdkChatComment: "Chat Completions",
  presetSdkResponsesComment: "Or Responses API",
  presetCurlListComment: "List exposed models",
  presetCurlChatComment: "OpenAI Chat Completions",
  presetCurlResponsesComment: "OpenAI Responses",
  presetCurlAnthropicComment: "Anthropic Messages",
  errorInvalidConfig: "Invalid Unified Gateway configuration.",
  errorLanAuthRequired:
    "API key authentication is required while LAN Sharing is enabled.",
  errorPersistFailed: "Could not save Unified Gateway configuration to disk.",
  errorBindFailed:
    "Could not bind the Unified Gateway listener on port {port}.",
  errorGatewayClosed: "Unified Gateway is shutting down.",
  errorTransitionCanceled:
    "Unified Gateway update was canceled because the gateway stopped.",
  errorDaemonUnavailable: "Local Computer Daemon is unavailable.",
  errorSecretUnavailable: "Could not read the Unified Gateway API key.",
  errorRotateKeyFailed: "Could not reset the Unified Gateway API key.",
  errorGeneric: "Unified Gateway request failed.",
});
