import { defineMessages } from "@/i18n/messages";

export const coreModuleLinkMessages = defineMessages("coreModuleLinks", {
  open: "Open {module}",
});

export const coreModulesMessages = defineMessages("coreModules", {
  pageTitle: "Core Modules",
  introDescription:
    "Turn built-in LingerX capabilities on or off to keep your workspace lean and release background windows, shortcuts, and listeners. Turning a module off never deletes your data.",
  dataSafetyBanner:
    "Disabling a module stops its background windows, hotkeys, and local listeners immediately, without deleting any notes, tasks, recordings, or pairings. Turn it back on anytime to restore right where you left off.",
  searchPlaceholder: "Filter modules by name or behavior…",
  clearSearch: "Clear search",
  clearFilters: "Clear filters",
  summaryCounts: "{enabled} active · {disabled} off",
  categoryAll: "All",
  categoryDesktop: "Desktop",
  categoryWorkspace: "Workspace",
  categoryAutomation: "Automation",
  categoryConnectivity: "Connectivity",
  resetDefaults: "Reset to defaults",
  resetToastOne: "Restored 1 disabled module",
  resetToastMany: "Restored {count} disabled modules",
  undo: "Undo",
  openModule: "Open",
  emptySearch: "No modules match your search.",
  statusRunning: "Running",
  statusStandby: "Standby",
  statusPausedByAirgap: "Paused by Air-Gapped",
  statusOff: "Off",
  statusNotInstalled: "Not installed",
  statusUnsupported: "Unsupported",
  labsLinkTitle: "Looking for experimental previews?",
  labsLinkDescription:
    "Early-stage features that start off by default live in Settings › Experimental features (Labs), separate from mature Core Modules.",
  labsLinkAction: "Open Labs",
  gateTitle: "{module} is turned off",
  gateDescription:
    "This Core Module is currently disabled in Settings › Modules. Your existing data is intact and will appear immediately when you re-enable it.",
  gateEnableAction: "Enable {module}",
  gateManageAction: "Open Modules Settings",
  // Per-module copy (all 12 built-in mature Core Modules)
  modHudIslandTitle: "Dynamic Island HUD",
  modHudIslandDescription:
    "Always-on-top floating pill showing active tasks and approvals.",
  modHudIslandResource:
    "Destroys floating Electron HUD window and clears refresh timers when off.",
  modQuickCaptureTitle: "Quick Ask & Quick Note",
  modQuickCaptureDescription:
    "Global hotkeys and lightweight floating launcher for instant capture.",
  modQuickCaptureResource:
    "Unregisters OS global shortcuts and destroys floating Quick Panel window when off.",
  modTerminalWorkspaceTitle: "Terminal Workspace",
  modTerminalWorkspaceDescription:
    "Integrated local tmux/HerdrCore terminal panes and worktree bridge.",
  modTerminalWorkspaceResource:
    "Stops local HerdrCore HTTP/WebSocket bridge and hides terminal rail button when off.",
  modVoiceTranscriptionTitle: "Voice & Transcription",
  modVoiceTranscriptionDescription:
    "Meeting recording, dictation, and floating Voice Mode windows.",
  modVoiceTranscriptionResource:
    "Unmounts voice session providers and closes floating voice windows when off.",
  modComputerAutomationTitle: "Computer Automation",
  modComputerAutomationDescription:
    "Local CUA host driver allowing agents to inspect and drive desktop windows.",
  modComputerAutomationResource:
    "Stops embedded CUA driver and pauses daemon automation hooks when off.",
  modRoutinesProactiveTitle: "Automations & Look Around",
  modRoutinesProactiveDescription:
    "Scheduled automated prompts, reminders, and proactive check-ins.",
  modRoutinesProactiveResource:
    "Pauses local reminder scheduler and proactive look-around sweeps when off.",
  modRoomDeckTitle: "Room Deck",
  modRoomDeckDescription:
    "Catch up on Rooms one card at a time, explore a random Room, or see which Agents are online.",
  modRoomDeckResource:
    "Hides shortcuts to catch up, explore a random Room, and find online Agents when off.",
  modPersonalKnowledgeTitle: "Personal Wiki",
  modPersonalKnowledgeDescription:
    "Structured knowledge base compiled from rooms, notes, and documents.",
  modPersonalKnowledgeResource:
    "Hides Wiki navigation and pauses wiki route prefetching when off.",
  modPersonalPulseTitle: "Personal Pulse",
  modPersonalPulseDescription:
    "Moments feed, Ideas board, and Goal checkpoints.",
  modPersonalPulseResource:
    "Hides Moments, Ideas, and Goals navigation entries when off.",
  modWorkDashboardTitle: "Work Dashboard",
  modWorkDashboardDescription:
    "Cross-room Kanban and list view of tracked work items.",
  modWorkDashboardResource:
    "Hides Dashboard navigation and pauses dashboard polling when off.",
  modExternalConnectorsTitle: "External Connectors & IM",
  modExternalConnectorsDescription:
    "iMessage bridge, WeChat / external IM channels, and third-party connectors.",
  modExternalConnectorsResource:
    "Stops local iMessage bridge and pauses external IM channel polling when off.",
  modCompanionMeshTitle: "Mobile Companion & Mesh",
  modCompanionMeshDescription:
    "LAN QR phone pairing and Tailscale multi-device hub connectivity.",
  modCompanionMeshResource:
    "Stops LAN HTTPS/mDNS companion server and Tailscale mesh gateway when off.",
});
