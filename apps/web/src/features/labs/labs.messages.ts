import { defineMessages } from "@/i18n/messages";

export const labsMessages = defineMessages("labs", {
  pageTitle: "Experimental features",
  introDescription:
    "Try in-progress ideas before they graduate. All features start off, apply immediately without restarting, and turning one off never deletes your saved data.",
  disableAll: "Disable all",
  disabledAllSessionOnlyToast:
    "Turned off {count} experimental features for this session only — browser storage could not be updated.",
  disabledAllToast: "Turned off {count} experimental features.",
  disabledOneSessionOnlyToast:
    "Turned off 1 experimental feature for this session only — browser storage could not be updated.",
  disabledOneToast: "Turned off 1 experimental feature.",
  undo: "Undo",
  simpleModeBanner:
    "Simple Mode is active. In-chat and sidebar entries stay hidden while you are in Simple Mode, even if enabled here.",
  storageFallbackBanner:
    "Browser storage is unavailable or full. Changes here apply to this session only and will not persist after reload.",
  storageFallbackToast:
    "Applied for this session only — browser storage could not be updated.",
  sectionPreviews: "Exploring previews",
  sectionPreviewsDescription:
    "Early interfaces and workflows that are still being refined.",
  sectionDiagnostics: "Diagnostics",
  sectionDiagnosticsDescription:
    "Internal troubleshooting tools for development and support.",
  badgePreview: "Preview",
  badgeDiagnostic: "Diagnostic",
  platformWebDesktop: "Web & Desktop",
  platformCrossPlatform: "Web, Desktop & Android",
  openFeature: "Open",
  routeGateBadge: "Experimental feature",
  routeGateTitle: "{feature} is currently turned off",
  routeGateDescription:
    "This feature is still being refined and stays off by default. Any data you previously created is preserved safely.",
  routeGateSimpleModeHint:
    "Simple Mode is active. Enabling opens this page directly while keeping chat and sidebar entries quiet.",
  routeGateEnableAndOpen: "Enable and open",
  routeGateOpenSettings: "Experimental settings",
  routeGateGoBack: "Go back",
  routeSimpleBanner:
    "Opened directly while Simple Mode is active. Navigation and chat entries remain hidden until Expert Mode.",
  routeSimpleManage: "Manage",
  featureLivingUiTitle: "Sidebar layout compare",
  featureLivingUiDescription:
    "Circle and compare two local Agent sidebar layouts with Option/Alt reveal. Appears at the top of the Room list; turning it off keeps normal computer grouping.",
  featureLifeAlchemyTitle: "Monthly receipts & Sunday Zine",
  featureLifeAlchemyDescription:
    "Monthly perforated receipt stubs, slow flashbacks, 14-day undercurrent notes, and Sunday folding zine in Library and Wiki. Turning it off keeps existing stubs.",
  featureTearOffPinnedCardsTitle:
    "Commute briefing tear-off & Pinned live cards",
  featureTearOffPinnedCardsDescription:
    "Tear off chat messages into commute briefing cards and pin live HTML widgets to the Library card wall. Turning it off keeps previously pinned cards.",
  featureLiveStudioTitle: "Live Studio & Supervisor Whip",
  featureLiveStudioDescription:
    "2.5D micro-office workspace radar, overnight timelapse export, and interactive Supervisor Whip nudges. Adds Live Studio to navigation and search.",
  featureLocalJuryTitle: "Local Jury (/jury)",
  featureLocalJuryDescription:
    "Run multi-persona local deliberation via /jury in the composer or Privacy Shield. Turning it off leaves Privacy Airlock and past verdict cards intact.",
  featureVoiceCompanionBotFmTitle: "Soundscape & World Radio (Bot FM)",
  featureVoiceCompanionBotFmDescription:
    "Live World Radio globe & shortwave tuner, calm Bot FM audio bar, offline daily commute podcast briefings, and the private live Meeting Coach sidebar. Turning it off stops playback immediately.",
  featureInstantReplayTitle: "Instant Replay diagnostics",
  featureInstantReplayDescription:
    "Internal reconnect deduplication replay controls under your own messages for mobile delivery troubleshooting.",
});
