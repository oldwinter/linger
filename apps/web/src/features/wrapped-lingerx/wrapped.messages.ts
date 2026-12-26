import { defineMessages } from "@/i18n/messages";

export const wrappedLingerxMessages = defineMessages("wrappedLingerx", {
  // Entry points & banner
  brandName: "LingerX",
  heroStamp: "WRAPPED",
  entryTitle: "LingerX Wrapped",
  entrySubtitle: "Your year in rhythm, agents, and local autonomy",
  bannerTitle: "Your {year} LingerX Wrapped is ready",
  bannerSubtitle:
    "Replay your rhythm, crew collaborations, local-first purity, and bespoke wallpaper.",
  bannerOpenCta: "Open Wrapped",
  bannerDismiss: "Dismiss",

  // Stage 0: Intro
  introAria: "LingerX Wrapped Intro",
  introTitleTopA: "Your",
  introTitleTopBYear: "{year}",
  introTitleTopB30d: "30-Day",
  introTitleBottomA: "LingerX",
  introTitleBottomB: "Wrapped",
  introSubtitleYear:
    "A theatrical look back at your rhythms, agent crew, and local-first autonomy.",
  introSubtitle30d:
    "A focused replay of your last 30 days across agents, automations, and local models.",
  periodFullYear: "{year}",
  periodLast30Days: "Last 30 Days",
  getStarted: "Get Started",
  loadingSummary: "Gathering your real workspace metrics…",
  loadFailedTitle: "Could not load your Wrapped data",
  loadFailedRetry: "Retry",
  sparseNotice:
    "Your workspace is still early — showing real numbers so far. Try Sample Preview to explore all 5 acts.",
  sparseSwitchToSample: "Preview Sample",
  samplePill: "SAMPLE PREVIEW",
  exitSample: "Live Data",
  unknownError: "Unknown error",

  // Chapter labels & nav
  chapterIntro: "Prologue",
  chapterRhythm: "01 · Rhythm & Night Watch",
  chapterCrew: "02 · Crew & Collaboration",
  chapterLocal: "03 · Local-First & Autonomy",
  chapterWallpaper: "04 · Fingerprint Wallpaper",
  chapterSummary: "05 · Grand Archive",
  navActsAria: "Acts",
  navActItemAria: "Act {number}",
  navContinue: "Continue",
  navBack: "Back",
  navReplay: "Replay",
  navClose: "Close",
  closeAria: "Close LingerX Wrapped",
  privacyAria: "Privacy and display options",
  muteAria: "Toggle ambient sound",

  // Act 1: Rhythm & Night Watch
  act1HeroTitle: "Rhythm & Night Watch",
  act1HeroSub:
    "Every spark you opened, and every hour your agents ran between 23:00 and 07:00.",
  act1InstalledEyebrow: "WORKSPACE SINCE",
  act1InstalledUnknown: "Active Space",
  act1DaysActiveLine: "{activeDays} active days · {daysSince} days in space",
  act1MessagesAwakened: "Messages exchanged",
  act1UserAndAgentSplit: "{userCount} from you · {agentRuns} agent runs",
  act1AfterHoursTitle: "After-hours autonomy",
  act1AfterHoursSub: "{percent}% ran between 23:00 and 07:00",
  act1AfterHoursEmpty: "No after-hours runs recorded yet",
  act1PeakHourLabel: "Most active hour",
  act1PeakHourEmpty: "No hourly activity yet",
  act1PeakWeekdayLabel: "Most productive day",
  act1PeakWeekdayEmpty: "No weekday peak yet",
  act1TopActionsLabel: "Top workflow actions",
  act1TopActionsEmpty: "No workflow actions recorded in this period",
  actionAgentReplies: "Agent Replies",
  actionAutomations: "Automations",
  actionTasks: "Tasks",
  actionDocuments: "Documents",
  actionMemories: "Memory Updates",
  actionVoice: "Voice Sessions",
  actionLivePanels: "Live Panels",

  // Weekdays
  weekdaySun: "Sunday",
  weekdayMon: "Monday",
  weekdayTue: "Tuesday",
  weekdayWed: "Wednesday",
  weekdayThu: "Thursday",
  weekdayFri: "Friday",
  weekdaySat: "Saturday",

  // Act 2: Crew & Collaboration
  act2HeroTitle: "Crew & Collaboration",
  act2HeroSub:
    "Your trusted agents, longest streaks, and the conversations that mattered most.",
  act2CollaborationsLabel: "Agent collaborations",
  act2ActiveAgentsSub: "{count} active agents in this window",
  act2TimelinePeakYear: "Busiest month",
  act2TimelinePeak30d: "Busiest day",
  act2TimelineEmpty: "No timeline activity yet",
  act2StreakUnit: "days",
  act2StreakLabel: "Longest consecutive active streak",
  act2HighlightEyebrow: "HIGHLIGHT THREAD",
  act2HighlightMessages: "{count} messages",
  act2HighlightOpen: "Open Thread",
  act2HighlightEmpty: "No highlight conversation yet",
  act2ArchetypeEyebrow: "WORKFLOW ARCHETYPE",
  act2TopAgentsLabel: "Top crew & handoffs",
  act2DirectVsDelegated: "Direct {direct} · Delegated {delegated}",
  act2TopPairBadge: "Top duo: {agentA} × {agentB} ({count})",
  act2NoAgentsYet: "No active agents in this window yet",

  // Archetypes
  archetypeNightArchitectTitle: "Night Architect",
  archetypeNightArchitectDesc:
    "Deep late-night craft with autonomous agents quietly carrying work past midnight.",
  archetypeOrchestratorTitle: "Crew Orchestrator",
  archetypeOrchestratorDesc:
    "Coordinating multiple specialist agents across parallel conversations and tasks.",
  archetypeLocalSovereignTitle: "Local Sovereign",
  archetypeLocalSovereignDesc:
    "Keeping reasoning, models, and memory anchored securely on your own hardware.",
  archetypeAutomationArtisanTitle: "Automation Artisan",
  archetypeAutomationArtisanDesc:
    "Turning recurring workflows into dependable background automations.",
  archetypeSteadyBuilderTitle: "Steady Builder",
  archetypeSteadyBuilderDesc:
    "Consistent daily momentum combining direct chats, docs, and durable memory.",

  // Act 3: Local-First & Autonomy
  act3HeroTitle: "Local & Autonomous",
  act3HeroSub:
    "Hardware-anchored privacy, self-running automations, and living knowledge.",
  act3LocalPurityLabel: "Local-first purity",
  act3LocalVsCloud: "{local} local · {cloud} cloud runs",
  act3LocalEmpty: "No model runs recorded yet",
  act3DaemonAirgap: "Live runtime · Air-gapped mode active",
  act3DaemonZeroEgress:
    "Live runtime · Zero external egress ({localCount} local)",
  act3DaemonObserved:
    "Live runtime · {localCount} local · {offDeviceCount} external",
  act3DaemonObservedWithUnclassified:
    "Live runtime · {localCount} local · {offDeviceCount} external · {unclassifiedCount} proxy/unknown",
  act3DaemonUnavailable: "Live runtime · Network telemetry unavailable",
  act3DaemonNoActivity: "Live runtime · No network requests observed yet",
  act3DaemonStale:
    "Runtime snapshot stale · Local service offline or reconnecting",
  act3DaemonOffline: "Runtime telemetry offline · Local service unreachable",
  act3AutomationsLabel: "Automations executed",
  act3AutomationSuccessRate: "{percent}% succeeded",
  act3AutomationNoOutcome: "Outcome history not recorded",
  act3AutomationsEmpty: "No automations executed in this window",
  act3KnowledgeEyebrow: "KNOWLEDGE & EVOLUTION VAULT",
  act3KnowledgeMemories: "Memories",
  act3KnowledgeRules: "Rules",
  act3KnowledgeDocs: "Docs",
  act3KnowledgePanels: "Live Panels",
  act3EnabledSkillsCurrent: "Enabled skills (current workspace)",
  act3ModelsAndChannelsLabel: "Top models & active channels",
  act3ModelTagLocal: "Local",
  act3ModelTagCloud: "Cloud",
  act3NoModelsYet: "No model usage recorded yet",
  act3ChannelsLabel: "Channels",
  act3NoChannelsYet: "Desktop / Web",
  act3ChannelDesktop: "Desktop",
  act3ChannelDesktopWeb: "Desktop / Web",
  act3ChannelDingTalk: "DingTalk",
  act3ChannelDiscord: "Discord",
  act3ChannelFeishu: "Feishu",
  act3ChannelIMessage: "iMessage",
  act3ChannelLark: "Lark",
  act3ChannelMatrix: "Matrix",
  act3ChannelMattermost: "Mattermost",
  act3ChannelMobile: "Mobile App",
  act3ChannelSignal: "Signal",
  act3ChannelSlack: "Slack",
  act3ChannelTelegram: "Telegram",
  act3ChannelWeb: "Web",
  act3ChannelWechat: "WeChat",
  act3ChannelWhatsapp: "WhatsApp",

  // Act 4: Wallpaper
  act4Synthesizing: "Synthesizing your data-fingerprint wallpaper…",
  act4SkipHint: "Click anywhere to reveal",
  act4TelemetryEvents: "EVENTS INDEXED",
  act4TelemetryNight: "NIGHT WATCH RATIO",
  act4TelemetryLocal: "LOCAL PURITY",
  act4TelemetryCrew: "ACTIVE CREW",
  act4TelemetryAutos: "AUTOMATIONS",
  act4TelemetrySeed: "FINGERPRINT SEED",
  act4PaletteAria: "Wallpaper palette",
  act4Title: "Your Fingerprint Wallpaper",
  act4Sub:
    "Deterministically woven from your night rhythm, local purity, crew breadth, and autonomy density.",
  paletteCrimson: "Crimson Obsidian",
  paletteOrchid: "Orchid Prism",
  paletteEmerald: "Emerald Vault",
  paletteCobalt: "Arctic Cobalt",
  btnSetWallpaper: "Set as Wallpaper",
  btnSettingWallpaper: "Setting…",
  btnPreviewDesktop: "Preview Desktop",
  btnSaveWallpaper: "Save Wallpaper",
  desktopModalTitle: "Desktop Wallpaper Preview",
  desktopModalSub:
    "Preview how your 2560×1440 generative fluted wallpaper sits behind your workspace.",
  desktopSpotlightPlaceholder: "Ask LingerX anything…",
  toastWallpaperApplied: "Wallpaper applied to your desktop",
  toastWallpaperSavedOnly:
    "Could not apply wallpaper ({error}). Saved to {path}",
  toastWallpaperFailed: "Could not apply wallpaper: {error}",
  toastWallpaperDownloaded: "Saved 2560×1440 PNG wallpaper",
  toastExportFailed: "Could not export image: {error}",
  exportErrorCanvasUnavailable:
    "Canvas 2D rendering is unavailable in this browser",
  exportErrorEncodeFailed: "Could not encode PNG image",

  // Act 5: Grand Summary Archive
  act5MedallionWrapped: "Wrapped",
  act5PeriodPill30d: "30 DAYS",
  act5ActiveDaysShort: "Active days",
  act5DailyPaceShort: "Events / active day",
  act5TopAgentShort: "Top agent",
  act5TopRoomShort: "Top thread",
  act5LocalPurityShort: "Local-first",
  act5AutomationsShort: "Automations",
  act5StreakShort: "Best streak",
  act5AfterHoursShort: "Night watch",
  btnCopyImage: "Copy as Image",
  toastImageCopied: "Summary snapshot copied to clipboard",
  toastImageDownloaded: "Summary snapshot saved as PNG",

  // Privacy & Display Popover
  popoverTitle: "Privacy & Display",
  popoverDesc:
    "All calculations stay inside your workspace. Toggle blur before sharing screenshots.",
  popoverPrivacyLabel: "Privacy Blur Mode",
  popoverPrivacySub:
    "Masks personal agent names, room titles, dates, and exact totals.",
  popoverSampleLabel: "Sample Preview Data",
  popoverSampleSub:
    "Preview the full 5-act experience with curated sample metrics.",
  popoverPeriodLabel: "Time Range",
  popoverShortcuts:
    "Keys: ← → navigate · 1–5 jump · P privacy · M sound · Esc close",
  redactedLabel: "Hidden",
  redactedRoom: "Private thread",
  redactedAgent: "Agent",
});
