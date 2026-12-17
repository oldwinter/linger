import { defineMessages } from "@/i18n/messages";

export const onboardingLxMessages = defineMessages("onboardingLx", {
  // Entry points & labels
  revisitBadge: "Guide",
  stepCounter: "Step {current} of {total}",
  skip: "Skip",
  back: "Back",
  next: "Continue",
  finish: "Start chatting",
  closeGuide: "Close guide",

  // Card 1: Desktop shortcut & feel (Raycast muscle-memory rehearsal)
  card1Title: "Summon LingerX from anywhere",
  card1Subtitle:
    "Try the global shortcut right now to feel the floating panel pop open above any app.",
  shortcutStageTitle: "Global Quick Panel",
  shortcutPresetDefault: "Default",
  shortcutPresetAlt: "Compact",
  shortcutRecordBtn: "Custom…",
  shortcutRecordingPrompt: "Press your shortcut… (Esc to cancel)",
  shortcutTryBtn: "Try it",
  shortcutDormantHint: "Press {keys} now to test",
  shortcutUnlockedBadge: "Unlocked — ready from any app",
  shortcutConflictWarn:
    "This shortcut conflicts with another app or Quick Capture. Pick another key.",
  shortcutMiniPlaceholder: "Ask Another Me anything, anytime…",
  shortcutMiniHintAsk: "Instant answer",
  shortcutMiniHintNote: "Quick capture",

  // Desktop toggles & permission promise
  toggleTrayTitle: "Menu bar tray & background launch",
  toggleTrayDesc:
    "Keeps pending and running counts in your menu bar and stays ready on startup.",
  trayPreviewNeedsYou: "1 pending",
  trayPreviewRunning: "2 active",
  toggleIslandTitle: "Dynamic Island status bar",
  toggleIslandDesc:
    "A compact floating status pill at the top of your screen. Off by default.",
  toggleIslandPreviewBtn: "Preview",
  toggleIslandHidePreviewBtn: "Hide preview",
  islandPreviewStatus: "Another Me · Standing by locally",
  permissionsPromiseTitle: "No system permission popups right now",
  permissionsPromiseBody:
    "Screen recording, accessibility, and microphone permissions are only requested when you actively use those features. On macOS, enabling screen recording later asks for a quick restart.",

  // Card 2: Trust radar & everyday starters
  card2Title: "Your computer is ready — pick a place to start",
  card2Subtitle:
    "Everything starts cleanly in Simple Mode. Switch to the full workspace anytime from the menu.",
  radarOutboundZero: "0 B outbound",
  radarAuditVerified: "Verified install · Ed25519",
  radarHardwareUnified: "{gpu} · {mem} unified memory",
  radarHardwareStandard: "{mem} memory · {disk} free",
  radarHardwareSimple: "{mem} memory",
  radarWebSummary: "Connected to your workspace · Local-first privacy",
  radarReadyModelsCount: {
    one: "{name} · {count} model",
    other: "{name} · {count} models",
  },
  radarReadySimple: "{name} ready",
  radarManageModels: "Manage models",
  radarRefresh: "Rescan",
  radarScanning: "Checking local environment…",
  bgDownloadActive: "Downloading {model} in background · {percent}%",
  bgDownloadVerifying: "Verifying {model}…",
  bgDownloadResumeHint: "Resumes automatically if you close LingerX.",
  bgDownloadCancel: "Cancel",

  // 3 everyday zero-jargon starter cards
  otherStarters: "Other ways to start",
  starterOrganizeTitle: "Organize scattered thoughts",
  starterOrganizeDesc:
    "Drop in rough meeting points or to-dos and turn them into clear next steps.",
  starterOrganizePrompt:
    "Turn these rough notes into a concise action plan with owners and deadlines: Alex finishes the draft by Wednesday, Sam sends feedback by Friday, and highlight anything still unclear.",
  starterFolderTitle: "Authorize a local folder or Obsidian vault",
  starterFolderDesc:
    "Read-only access without moving or copying your original files.",
  starterFolderBadge: "Read-only · Files stay put",
  starterFolderPicked: "Read-only access granted: {label}",
  starterFolderPrompt:
    'I just granted read-only access to my local folder "{label}". Summarize what is inside and suggest three ways we can work with it.',
  starterFolderWebPrompt:
    "Walk me through connecting a local folder or Obsidian vault so Another Me can read it without moving my files.",
  starterChatTitle: "Chat directly with Another Me",
  starterChatDesc: "Jump straight into a calm, distraction-free conversation.",
  kbdHintCard1: "Press your shortcut to try · Enter to continue · Esc to skip",
  kbdHintCard2: "Press 1, 2, or 3 to start · Esc to close",

  // Emerald local trust pill & install audit popover
  trustLocalPill: "Local · 0 B outbound",
  trustLocalShort: "0 B outbound",
  installAuditTitle: "Install verification",
  installAuditVerified: "Ed25519 & SHA-256 verified",
  installAuditSummary:
    "{verified}/{total} components verified · {size} downloaded",
  installAuditDomains: "Sources: {domains}",
  installAuditVersion: "Installer v{version}",

  // 6-item Day 1-7 Onboarding Checklist
  checklistTitle: "Getting started checklist",
  checklistSubtitle: "Go at your own pace — hide this anytime.",
  checklistReopenGuide: "Open interactive guide",
  checklistHidePill: "Hide home pill",
  checklistShowPill: "Show home pill",
  checklistAllDone: "All set — you have explored the essentials.",
  checklistDesktopOnly: "Desktop app",
  milestoneFirstChatTitle: "Send your first message & check 0 B outbound",
  milestoneFirstChatDesc:
    "Start a chat and click the green local badge to inspect traffic.",
  milestoneQuickPanelTitle: "Summon the Quick Panel with {keys}",
  milestoneQuickPanelDesc:
    "Ask Another Me from above any app without switching windows.",
  milestoneFolderGrantTitle: "Mount a local folder or Obsidian vault",
  milestoneFolderGrantDesc:
    "Grant read-only access so Another Me can answer from your files.",
  milestoneRoutineTitle: "Save a recurring task as an Automation or Helper",
  milestoneRoutineDesc:
    "Automate weekly summaries or recurring checks from your chat.",
  milestonePhoneTitle: "Pair your phone with a single QR code",
  milestonePhoneDesc:
    "Keep up with Another Me and approvals while away from your desk.",
  milestoneExpertTitle: "Preview Expert mode whenever you are ready",
  milestoneExpertDesc:
    "Explore the full multi-panel workspace without changing your default.",
  milestoneActionGo: "Try",
  milestoneActionOpen: "Open",
  milestoneActionDone: "Done",

  // Simple Mode Settings guardrail
  settingsBackToSimple: "Back to Simple Chat",
  settingsEssentialsHeading: "Essentials",
  settingsEssentialModels: "Models & Privacy",
  settingsEssentialShortcuts: "Shortcuts & Desktop",
  settingsEssentialPhones: "Phone Pairing",
  settingsEssentialChannels: "Channels",
  settingsQuickPairPhone: "Quick Pair QR",
  settingsEssentialInterface: "Interface Mode & Profile",
  settingsEssentialGuide: "Onboarding Guide",
  settingsShowAllExpert: "Show all Expert settings",
  settingsHideAllExpert: "Back to essentials",
  settingsSimpleNotice:
    "Showing essentials for Simple Mode. Expand anytime for full controls.",

  // Unified single-QR phone pairing overlay
  quickPairTitle: "Pair your phone",
  quickPairSubtitle:
    "Open the LingerX Mobile App and scan this QR code to connect instantly.",
  quickPairClose: "Close phone pairing",
  quickPairStatusStarting: "Activating temporary local pairing channel…",
  quickPairStatusTempReady:
    "Local pairing channel temporarily enabled · Waiting for phone scan",
  quickPairStatusReady: "Local pairing channel ready · Waiting for phone scan",
  quickPairStatusRelayReady: "Encrypted Relay ready · Works away from Wi-Fi",
  quickPairStatusUnavailable:
    "Connect to Wi-Fi or check Relay settings to generate a pairing code.",
  quickPairTempAutoCloseHint:
    "If you close without pairing, this temporary channel shuts off automatically.",
  quickPairModeLan: "LAN Direct (Same Wi-Fi)",
  quickPairModeLanRecommended: "Recommended",
  quickPairModeRelay: "Encrypted Relay",
  quickPairModePin: "6-Digit Code",
  quickPairQrLabel: "LingerX phone pairing QR code",
  quickPairExpiresIn: "Expires in {min}:{sec}",
  quickPairExpired: "This pairing code expired.",
  quickPairRefreshCode: "New code",
  quickPairCopyLink: "Copy pairing link",
  quickPairCopyPin: "Copy code",
  quickPairCopied: "Copied",
  quickPairPinHint:
    'On your phone, tap "6-digit pairing code" and enter the code below.',
  quickPairPinHostLabel: "Desktop address",
  quickPairPinFingerprintLabel: "TLS fingerprint",
  quickPairLanUnavailable:
    "No local Wi-Fi or Tailscale address found. Switch to Encrypted Relay to pair over any network.",
  quickPairRelayUnavailable:
    "Encrypted Relay is not enabled on this server yet. Stay on the same Wi-Fi to use LAN Direct.",
  quickPairRelayConfirmTitle: "Confirm code on your phone",
  quickPairRelayConfirmHint:
    "Make sure this 6-digit code matches the code shown on your phone before approving.",
  quickPairRelayApprove: "Approve phone",
  quickPairRelayReject: "Reject",
  quickPairRelayApproving: "Approving…",
  quickPairSuccessTitle: "Phone paired",
  quickPairSuccessBody: "{name} is now connected to this computer.",
  quickPairSuccessDefaultName: "Your phone",
  quickPairSuccessChecklistNote:
    'Checklist item "Pair your phone" is now checked off.',
  quickPairDone: "Done",
  quickPairAdvancedSettings: "Advanced phone settings",
});
