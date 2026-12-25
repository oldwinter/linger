import { defineMessages } from "@/i18n/messages";

/** Settings › Point & Chat (Desktop dedicated page) & Shortcuts summary row. */
export const pointChatSettingsMessages = defineMessages("pointChatSettings", {
  title: "Point & Chat",
  description:
    "Point at any UI element or drag a screen region to ask an Agent with live on-screen context.",
  tryNow: "Try Point & Chat now",
  startingSession: "Starting…",
  startFailed: "Could not start Point & Chat.",
  usageGuideButton: "Usage guide",
  usageGuideTitle: "How Point & Chat works",
  usageGuideStep1:
    "Press your global shortcut anywhere to open the multi-display element picker. Hover to snap elements, use ↑ / ↓ or scroll to adjust depth, or drag to box-select a region.",
  usageGuideStep2:
    "Click or release to anchor the floating card right beside your target. Toggle screenshot or surrounding context, or trigger one-click prompts and zero-token actions (copy locally or save to workspace Pocket Notes).",
  usageGuideStep3:
    "Send your question to continue in an in-place multi-turn card. Press Cmd/Ctrl+Shift+P to re-point, or Cmd/Ctrl+O to promote the thread into the main window.",
  usageGuideClose: "Close guide",
  openDedicatedSettings: "Open Point & Chat settings",
  desktopOnlyTitle: "Available in LingerX Desktop",
  desktopOnlyDescription:
    "Point & Chat uses native screen snapping, floating panels, and on-device privacy guardrails that require the LingerX Desktop app.",
  desktopOnlyBackToShortcuts: "Back to Shortcuts",
  coreModuleSuspendedTitle: "Quick Capture core module is turned off",
  coreModuleSuspendedDescription:
    "Point & Chat global shortcuts and floating cards are paused while the Quick Capture module is disabled.",
  coreModuleSuspendedAction: "Open Core Modules",

  enableLabel: "Enable Point & Chat",
  enableDescription:
    "Activate the global screen pointer from any app on this computer.",
  shortcutLabel: "Global shortcut",
  shortcutDisabled: "Disabled",
  shortcutChange: "Change shortcut",
  shortcutCancel: "Cancel",
  shortcutReset: "Reset default",
  shortcutRecordPrompt:
    "Press a shortcut with Cmd/Ctrl or Alt, or press Escape to cancel.",
  shortcutRequiresModifier: "Include Cmd, Ctrl, or Alt with another key.",
  shortcutConflict:
    "Another app already registered this Point & Chat shortcut. Pick a different key combination or turn it off.",

  // Live Preview Stage
  previewSectionTitle: "Live preview",
  previewSectionHint:
    "Every change below updates this simulated floating card immediately so you can tune layout, transparency, and chip ordering before triggering.",
  previewScenarioTerminal: "Terminal error",
  previewScenarioWeb: "Web article",
  previewScenarioRegion: "Region chart",
  previewStageComposer: "Stage 1 · Ask",
  previewStageChat: "Stage 2 · Chat",
  previewHoverHint: "Hover card to test 100% solid focus",
  previewHoverSolidBadge: "Hovered · 100% solid",
  previewOpacityBadge: "Opacity {percent}%",
  previewCompactBadge: "Compact",
  previewPinnedBadge: "Pinned on top",
  previewUnpinnedBadge: "Normal layer",
  previewResizableBadge: "Resizable · {width}×{height}",
  previewSmartOrderBadge: "Smart order active",
  previewAskPlaceholder: "Ask LingerX about this target…",
  previewFollowUpPlaceholder: "Ask a follow-up…",
  previewChatReplySample:
    "The crash happens because `quickActions` can be missing in older configs. Adding `.default(...).catch(...)` keeps upgrades resilient.",
  previewScreenshotPill: "Screenshot",
  previewContextPill: "Context",
  previewTerminalTarget: "Ghostty · TypeError stack trace",
  previewWebTarget: "Browser · Architecture RFC",
  previewWebHeadline:
    "Every Point & Chat capture passes through four on-device privacy layers before formatting the prompt envelope.",
  previewWebBody:
    "Layer 1 strips secure inputs and excluded apps, Layer 2 scrubs secrets and URL tokens, Layer 3 neutralizes injection tags, and Layer 4 enforces the 4 KB cap.",
  previewRegionTarget: "420 × 260 region · Latency chart",
  previewRegionChartTitle: "P95 Latency Breakdown (ms)",
  previewAirgapBlockedBadge: "Air-Gap blocked · switch to local model",

  // Floating Window & Toolbar
  windowSectionTitle: "Floating window & toolbar",
  windowSectionHint:
    "Control how the floating card stays out of your way while reading code, logs, or documents underneath.",
  compactModeLabel: "Compact mode",
  compactModeDescription:
    "Collapse Stage 1 into a slim bar with icon-only quick actions (hover for tooltips) so less of your screen is covered.",
  rememberSizeLabel: "Remember conversation card size",
  rememberSizeDescription:
    "Drag any edge of the Stage 2 chat card to resize it and reuse that size next time.",
  rememberSizeSaved: "Saved: {width} × {height} px",
  rememberSizeReset: "Reset size",
  autoPinLabel: "Always on top by default",
  autoPinDescription:
    "Keep the floating card above other apps when opened. You can toggle the top-bar pin button anytime.",
  autoCloseLabel: "Auto-close when focus leaves",
  autoCloseDescription:
    "Safely dismiss an idle card when you click away. Never closes while streaming, recording voice, holding unsent draft text, showing a popover, or manually pinned.",
  autoCloseOff: "Off (keep open)",
  autoCloseIdleStage1: "Idle in Stage 1 only",
  autoCloseIdleAll: "Idle in Stage 1 & Stage 2",
  opacityLabel: "Window opacity",
  opacityDescription:
    "Keep translucent cards readable with a enforced 65% floor so underlying code remains visible without washing out text.",
  opacityLinuxNote:
    "Window opacity requires a composited desktop (such as Wayland). Non-composited Linux sessions automatically stay 100% solid.",
  opaqueOnHoverLabel: "100% solid on hover or focus",
  opaqueOnHoverDescription:
    "Automatically snap the card back to full opacity while your pointer is over it or you are typing.",

  // Capture Context & Default Agent
  contextAgentSectionTitle: "Context & default Agent",
  contextAgentSectionHint:
    "Choose what screen metadata accompanies each turn and which Agent responds first.",
  includeScreenshotLabel: "Include cropped screenshot",
  includeScreenshotDescription:
    "Attach a tight crop of the pointed target. Text-only local models automatically omit images.",
  includeSurroundingLabel: "Include surrounding app context",
  includeSurroundingDescription:
    "Include nearby window and app context around the pointed element.",
  defaultAgentLabel: "Default target Agent",
  defaultAgentDescription:
    "Choose which Agent answers first when you trigger Point & Chat.",
  defaultAgentAnotherMe: "Another Me (default)",
  agentBadgeLocal: "Local · 0 B",
  agentBadgeCloud: "Cloud",
  agentBadgeVision: "Vision",
  agentBadgeTextOnly: "Text only",
  agentBadgeUnavailable: "Target Agent unavailable",
  agentBadgeAirgapBlocked: "Air-Gap blocked",
  openModelSettings: "Model settings",
  reasoningEffortLabel: "Fast thinking effort",
  reasoningEffortDescription:
    "Tune response speed for ephemeral Point & Chat turns without changing the Agent's main Room configuration.",
  effortDefault: "Follow Agent default",
  effortLow: "Low (Fast)",
  effortMedium: "Medium",
  effortHigh: "High",

  // Quick Actions
  quickActionsSectionTitle: "Quick actions",
  quickActionsSectionHint:
    "Customize one-click prompt chips and zero-token actions (local clipboard copy and workspace Pocket Note) shown in Stage 1. Custom prompts always run through the 4-layer local privacy pipeline and Air-Gap checks.",
  smartOrderingLabel: "Smart order by target",
  smartOrderingDescription:
    "Automatically bubble the most relevant actions to the front for terminals/code editors, box-selected visuals, or browser articles.",
  addCustomAction: "Custom action",
  resetActions: "Reset defaults",
  resetActionsConfirm: "Confirm reset",
  resetActionsCancel: "Cancel",
  actionLimitReached: "Up to {max} quick actions can be configured.",
  actionKindPromptSend: "One-click send",
  actionKindPromptFill: "Fill input",
  actionKindLocalZeroToken: "Local · 0 tokens",
  actionKindWorkspaceNote: "0 tokens · Workspace Pocket Note",
  actionMoveUp: "Move up",
  actionMoveDown: "Move down",
  actionEdit: "Edit",
  actionDelete: "Delete",
  actionEnableAria: "Enable {name}",
  actionEditorTitleNew: "New custom quick action",
  actionEditorTitleEdit: "Edit quick action",
  actionFieldName: "Action name",
  actionFieldNamePlaceholder: "e.g. Deep dive, Extract SQL, Critique UX",
  actionFieldIcon: "Icon",
  actionFieldPrompt: "Prompt template",
  actionFieldPromptPlaceholder:
    "Write the instruction sent with the sanitized screen context…",
  actionFieldSubmitMode: "Trigger behavior",
  actionFieldSubmitSend: "Send immediately",
  actionFieldSubmitFill: "Fill composer input",
  actionFieldTargetAgent: "Target Agent (optional)",
  actionFieldTargetAgentDefault: "Follow default Agent",
  actionFieldEffort: "Thinking effort override (optional)",
  actionFieldEffortFollow: "Follow Point & Chat default",
  actionSave: "Save action",
  actionCancel: "Cancel",
  actionValidationNameRequired: "Enter a short name for this quick action.",
  actionValidationPromptRequired:
    "Enter a prompt instruction for this quick action.",

  // Built-in action labels & prompts (for Web preview & editor)
  builtInExplainLabel: "Explain",
  builtInExplainPrompt: "Explain this clearly and concisely.",
  builtInSummarizeLabel: "Summarize",
  builtInSummarizePrompt: "Summarize the key points from this.",
  builtInTranslateLabel: "Translate",
  builtInTranslatePrompt:
    "Translate this clearly while keeping the original meaning.",
  builtInFixLabel: "Fix",
  builtInFixPrompt: "Spot any issues here and suggest how to fix them.",
  builtInCopyCaptureLabel: "Copy capture",
  builtInSaveNoteLabel: "Save to Pocket Note",

  // Privacy Shield & Custom Exclusions
  privacySectionTitle: "Privacy shield & app exclusions",
  privacySectionHint:
    "On-device Layer 1–4 protection always runs before anything leaves your machine and cannot be bypassed by custom actions.",
  privacyAlwaysOnBadge: "Always on",
  privacyLayer1Title: "Password & secure input blocking",
  privacyLayer1Desc:
    "Blocks AX/UIA password fields and strips text and screenshots fail-closed.",
  privacyLayer2Title: "20+ password managers & private windows",
  privacyLayer2Desc:
    "Automatically blocks 1Password, Bitwarden, Keychain, KeePassXC, and incognito/private browser windows.",
  privacyLayer3Title: "Secrets & URL credential redaction",
  privacyLayer3Desc:
    "Scrubs API keys, bearer tokens, JWTs, private keys, and sensitive query parameters locally.",
  privacyLayer4Title: "4 KB prompt-fenced context ceiling",
  privacyLayer4Desc:
    "Neutralizes prompt-injection tags and caps serialized context strictly at 4,096 UTF-8 bytes.",
  privacyNetworkLabel: "Current outbound mode",
  privacyNetworkAirgap: "Air-Gapped · 0 B outbound",
  privacyNetworkStandard: "Standard · follows selected Agent model",
  privacyOpenAirlock: "Privacy Airlock",
  privacyExclusionsTitle: "Custom sensitive app exclusions",
  privacyExclusionsDescription:
    "Enforced inside Layer 1 alongside built-in password manager rules. Matches app name, bundle ID, or process name on macOS/Windows, and app name on Linux.",
  privacyExclusionPlaceholder:
    "App name or bundle ID (e.g. Banking, com.apple.mail, Slack)",
  privacyExclusionInvalidPattern:
    "Enter at least 2 valid characters (bare .app or .exe suffixes are not allowed).",
  privacyPolicyNoScreenshot: "No screenshot (keep redacted text)",
  privacyPolicyBlockAll: "Block all capture",
  privacyExclusionPolicyLabel: "Exclusion policy",
  privacyAddExclusion: "Add exclusion",
  privacyRemoveExclusion: "Remove",
  privacyExclusionEmpty:
    "No custom app exclusions yet. Built-in 4-layer privacy guardrails remain active for all apps.",
  privacyExclusionDuplicate:
    "That app pattern is already in your exclusion list.",
  privacyExclusionLimitReached:
    "Up to {max} app exclusion rules can be configured.",

  // macOS Permissions
  permissionsHeading: "macOS permissions",
  permissionsRefresh: "Refresh",
  permissionAccessibility: "Accessibility",
  permissionAccessibilityHint:
    "Enables live element snapping and text capture across apps.",
  permissionScreenRecording: "Screen Recording",
  permissionScreenRecordingHint:
    "Enables cropped target screenshots when using vision-capable models.",
  permissionGranted: "Granted",
  permissionNotGranted: "Not granted",
  permissionRelaunchNeeded: "Relaunch required",
  permissionGrant: "Grant",
  permissionOpenSettings: "Open System Settings",
  permissionRelaunch: "Relaunch LingerX",
  permissionActionFailed:
    "Could not update macOS permissions. Open System Settings and try again.",
  saveFailed: "Could not update Point & Chat settings.",
  loadFailedTitle: "Could not load Point & Chat settings",
  loadFailedDescription:
    "The desktop bridge did not return your current Point & Chat configuration. Try reloading.",
  loadFailedRetry: "Retry",
});
