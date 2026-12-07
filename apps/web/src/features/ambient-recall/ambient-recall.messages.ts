import { defineMessages } from "@/i18n/messages";

export const ambientRecallStrings = defineMessages("ambientRecall", {
  pageTitle: "Ambient & Recall",
  pageSubtitle:
    "Zero-cost local ambient watchers and private on-device screen recall.",
  tabSentinel: "Ambient Sentinel",
  tabScreenRecall: "Screen Recall",
  tabsLabel: "Ambient Sentinel and Screen Recall views",
  loading: "Loading local ambient settings",
  loadErrorTitle: "Could not load local ambient settings",
  loadErrorBody:
    "Check that the LingerX Desktop app is running on this computer, then try again.",
  retry: "Retry",
  refresh: "Refresh",
  desktopOnlyTitle: "Available in the LingerX Desktop app",
  desktopOnlyBody:
    "Ambient Sentinel and 100% Local Screen Recall run strictly on this computer inside the LingerX Desktop shell so sensitive signals never leave your device.",

  // Status badges
  statusActive: "Active",
  statusOff: "Off (Opt-In)",
  statusPaused: "Paused",
  statusPausedUntil: "Paused until {time}",
  badgeLocalOnly: "100% Local — Zero Cloud Upload",
  badgeZeroCost: "Zero Cloud Tokens",

  // Ambient Sentinel section
  sentinelTitle: "24/7 Local Ambient Sentinel",
  sentinelSubtitle:
    "Pre-filters local signals deterministically in under 1 ms and escalates only candidates to your loopback small model.",
  sentinelMasterLabel: "Enable Ambient Sentinel",
  sentinelMasterDescription:
    "Stays off by default. Turn on only the local sources you want watched.",
  sentinelPreviewNotice:
    "Experimental preview: background desktop watchers are still being connected. Rules you add here are compiled and saved locally for when watchers go live.",
  sentinelPause: "Pause",
  sentinelResume: "Resume",
  sentinelSourcesHeading: "Signal Sources",
  sentinelSourcesMeta: "{active} of 4 enabled",
  sourceClipboardTitle: "Clipboard Watcher",
  sourceClipboardDescription:
    "Debounced text diffing. Automatically skips empty, oversized, secret, and password-manager copies.",
  sourceDownloadsTitle: "Downloads Directory",
  sourceDownloadsDescription:
    "Detects new PDFs, invoices, research papers, and archives with bounded metadata.",
  sourceTerminalTitle: "Terminal Errors (herdr-core)",
  sourceTerminalDescription:
    "Watches local terminal error, blocked, and non-zero exit transitions.",
  sourceBrowserTitle: "Browser Context",
  sourceBrowserDescription:
    "Receives page title and URL cluster updates while dropping private tabs and query tokens.",

  // Efficiency card
  efficiencyHeading: "Noise Filtered vs Triggered",
  efficiencyDropRate: "{pct}% filtered locally",
  metricEventsSeen: "Events Seen",
  metricSilentlyDropped: "Silently Dropped",
  metricTriggered: "Triggered",
  metricCloudAvoided: "Cloud Calls Avoided",
  efficiencyFootnote:
    "Every dropped and classified event ran locally at zero cloud cost.",

  // Rules
  rulesHeading: "Compiled Rules (My Rules)",
  rulesEmpty:
    "No ambient rules yet. Add a natural-language condition below to compile local matchers.",
  addRuleHeading: "Add Rule",
  ruleNameLabel: "Rule name",
  ruleNamePlaceholder: "e.g. Invoice archival",
  ruleConditionLabel: "Natural condition",
  ruleConditionPlaceholder:
    "e.g. When a new invoice or receipt .pdf is downloaded",
  ruleActionLabel: "Preferred action",
  actionQuickNote: "Quick Note Prompt",
  actionWakeAnotherMe: "Wake Another Me",
  ruleAddButton: "Compile & Add Rule",
  ruleRemove: "Remove",
  ruleRemoveConfirmTitle: "Delete sentinel rule?",
  ruleRemoveConfirmDescription:
    "This permanently deletes the rule “{name}”, including its natural-language condition and compiled local matchers. This action cannot be undone.",
  ruleRemoveConfirmAction: "Delete rule",
  ruleToggleLabel: "Toggle rule {name}",
  ruleCooldownLabel: "Cooldown {minutes}m",
  ruleFrequencyBadge: "{count}x / {minutes}m",
  ruleFormError:
    "Enter both a rule name and a condition (at least 3 characters).",

  // Trigger feed
  triggersHeading: "Recent Triggers",
  triggersEmpty: "No triggers yet. Quiet by design.",
  triggerConfidence: "{pct}% confidence",
  triggerSaveQuickNote: "Save to Quick Note",
  triggerWakeAnotherMe: "Wake Another Me",
  triggerDismiss: "Dismiss",
  triggerAccepted: "Acted on",
  triggerDismissed: "Dismissed",
  triggerPending: "Pending",
  triggerActionUnavailable:
    "Quick action is unavailable outside a connected workspace session.",
  triggerAnotherMeUnavailable:
    "Another Me room is unavailable in this workspace.",
  triggerActionFailed: "Could not complete the quick action.",
  actionFailed: "Could not save this change. Try again.",

  // Screen Recall section
  recallTitle: "100% Local Screen Recall",
  recallSubtitle:
    "Change-gated on-device visual memory. Never records blind video and rejects any non-loopback endpoint.",
  recallMasterLabel: "Enable Local Screen Recall",
  recallMasterDescription:
    "Captures only on active window switch or perceptual visual delta. Defaults to zero-GPU native OCR so your 24 GB Mac keeps full memory headroom for local chat models.",
  recallIndexingModeLabel: "Indexing engine",
  indexingModeNativeOcr: "Native OCR (Zero GPU · Recommended)",
  indexingModeLocalVlm: "Local VLM (Experimental · Uses GPU)",
  recallPause30m: "Pause 30m",
  recallResume: "Resume",
  recallDeleteLastHour: "Delete Last Hour",
  recallDeleteLastHourConfirmTitle: "Delete last hour of screen recall?",
  recallDeleteLastHourConfirmDescription:
    "This permanently removes all indexed visual memories and local raw frames captured in the last hour. This action cannot be undone.",
  recallDeleteLastHourConfirmAction: "Delete last hour",
  recallDeletedFeedback:
    "Deleted {records} recall records and {files} local raw frames from the last hour.",
  recallRetentionLabel: "Raw-frame retention TTL",
  retention0h: "0h — Delete immediately after indexing",
  retention1h: "1 hour",
  retention6h: "6 hours",
  retention24h: "24 hours (Default)",
  retention72h: "72 hours",

  // Recall search & timeline
  recallSearchHeading: "Visual Memory Timeline",
  recallSearchPlaceholder:
    "Search remembered screens, text, links, or visual tags…",
  recallSearchLabel: "Search screen recall memory",
  recallFilterApp: "Filter by app",
  recallFilterColor: "Filter by color",
  recallFilterTag: "Filter by tag",
  recallFilterRange: "Filter by date range",
  filterAllApps: "All apps",
  filterAllColors: "All colors",
  filterAllTags: "All tags",
  rangeAll: "All time",
  rangeLastHour: "Last hour",
  rangeToday: "Today",
  rangeLast7Days: "Last 7 days",
  recallClearFilters: "Clear filters",
  recallTimelineEmpty:
    "No remembered screen moments match your current filters.",
  recallReasonWindowSwitch: "Window switch",
  recallReasonVisualDelta: "Visual change",
  recallReasonManual: "Manual capture",
  recallRawPurged: "Raw frame purged",
  recallRawRetained: "Local frame retained",
  recallDeleteItem: "Delete memory",
  recallDeleteItemConfirmTitle: "Delete this visual memory?",
  recallDeleteItemConfirmDescription:
    "This permanently removes the visual memory for {target} along with any retained local raw frame. This action cannot be undone.",
  recallDeleteItemConfirmAction: "Delete memory",
  recallResultCount: {
    one: "{count} moment",
    other: "{count} moments",
  },

  // Privacy exclusions
  privacyHeading: "Privacy Exclusions",
  privacySubtitle:
    "Excluded apps and sensitive windows are skipped before a single pixel is captured.",
  privacyBuiltinLabel: "Always Protected (Built-In)",
  builtinPasswordManagers: "Password Managers & Keychains",
  builtinPrivateBrowsing: "Private & Incognito Browser Windows",
  builtinBankingAndAuth: "Banking, Payment & Authentication Prompts",
  privacyBlockedAppsLabel: "Blocked Apps",
  privacyBlockedAppsPlaceholder: "Add app name (e.g. Signal)",
  privacyBlockedPatternsLabel: "Blocked Window Title Patterns",
  privacyBlockedPatternsPlaceholder:
    "Add keyword or /regex/ (e.g. Confidential)",
  privacyAdd: "Add",
  privacyRemove: "Remove {item}",
  privacyNoBlockedApps: "No custom blocked apps added.",
  privacyNoBlockedPatterns: "No custom title patterns added.",
});
