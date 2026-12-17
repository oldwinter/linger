import { defineMessages } from "@/i18n/messages";

export const worldRadioMessages = defineMessages("worldRadio", {
  // General & Navigation
  breakStageTitle: "World Radio Break",
  openBreakStage: "Open 5-min Break Stage",
  openPopoverLabel: "Open World Radio tuner",
  closePopoverLabel: "Close World Radio tuner",
  roomDeckBreakLink: "Take a 5-min World Radio break",
  backToWorkspace: "Back",

  // Playback & Controls
  playLocalAmbient: "Play Local Ambient",
  pauseLocalAmbient: "Pause Local Ambient",
  roamNext: "Roam next station",
  muteAudio: "Mute audio",
  unmuteAudio: "Unmute audio",
  favoriteAdd: "Save station to favorites",
  favoriteRemove: "Remove station from favorites",
  statusBuffering: "Tuning…",
  statusLive: "Live",
  statusPaused: "Paused",
  statusError: "Stream unreachable — try roaming to another station",
  statusAirGapped: "Air-gapped mode — switched to Local Ambient (0 B)",
  statusNoMatch: "No stations match current filters",

  // Transparency Pill
  telemetryStream: "↓ {kbps} kbps · ↑ 0 B",
  telemetryIdle: "↓ 0 B · ↑ 0 B",
  telemetryLocal: "Local · 0 B",
  openNetworkActivity: "Inspect network activity",

  // Source Switch
  sourceLabel: "Audio source",
  sourceWorldRadio: "World Radio",
  sourceLocalAmbient: "Local Ambient",

  // Language Filter
  languageFilterLabel: "Language filter",
  languageModeSkipKnown: "Skip known",
  languageModeLearn: "Learn",
  languageModeAll: "All",
  languageKnownHint: "Skipping {languages} to stay ambient",
  languageLearnPrompt: "Choose languages to hear",

  // Auto-Roam & Region
  autoRoamLabel: "Auto-roam",
  autoRoamOff: "Off",
  autoRoamMinutes: "{minutes}m",
  countryLockActive: "Locked to {country}",
  countryLockClear: "Unlock region",
  favoritesMapToggle: "Favorites map",
  favoritesFilterAria: "Show favorite stations only ({count} saved)",
  favoritesEmptyNotice:
    "No favorite stations saved yet. Click the heart below to save the current station.",
  favoritesShowAllAction: "Show all stations",
  favoritesCount: "{count} saved",
  exploredCountriesCount: "{count} countries explored",

  // Solar Phase & Opt-in Weather
  solarDay: "Daylight",
  solarNight: "Night",
  solarDawn: "Dawn",
  solarDusk: "Dusk",
  weatherToggleLabel: "Live local weather",
  weatherOptInHint: "Off by default (queries Open-Meteo when enabled)",
  weatherClear: "Clear",
  weatherCloudy: "Cloudy",
  weatherFog: "Fog",
  weatherDrizzle: "Drizzle",
  weatherRain: "Rain",
  weatherSnow: "Snow",
  weatherStorm: "Storm",

  // Bot FM Quick Controls in Popover
  botFmEarconsToggle: "Status earcons",
  botFmWhisperToggle: "Agent whispers",

  // Break Timer & Recall-on-Agent-Ready
  breakTimerLabel: "Break timer",
  breakDurationMin: "{minutes}m",
  breakActiveRemaining: "Break {remaining}",
  breakCancel: "End break",
  recallToggleLabel: "Call me back when Agent finishes",
  recallWatchingCount: "Watching {count} active",
  recallWatchingIdle: "Watching for Needs You",
  recallBannerTitle: "Your Agent is ready",
  recallBannerTimerTitle: "Break complete",
  recallBannerReturn: "Return to Room",
  recallBannerStay: "Stay on radio",

  // Globe & Themes
  globeAriaLabel: "Interactive World Radio globe",
  themeLabel: "Globe palette",
  themeNocturneBrass: "Nocturne Brass",
  themeDotscapeGlass: "Dotscape Glass",
  themePorcelainInk: "Porcelain Ink",
  vernierScaleLabel: "Shortwave longitude tuning dial",

  // AI Natural-Language Tuner
  aiTunePlaceholder: "Press / — e.g. 3am Tokyo jazz, no English…",
  aiTuneSubmit: "Tune",
  aiTuneClear: "Clear filters",
  aiTuneRemoveChip: "Remove filter {label}",

  // On-Device 15s Translate
  translatePlayFirst: "Play a station first to capture the last 15 seconds.",
  translateRecentButton: "Understand last 15s",
  translateBusy: "Transcribing locally…",
  translateBadgeOnDevice: "On-device ASR · ↑ 0 B",
  translateUnavailableBridge:
    "Connect Local Computer to transcribe and translate recent radio audio privately on-device.",
  translateUnavailableNoModel:
    "Install a local Whisper speech model in Settings › Models to transcribe radio audio with zero cloud upload.",
  translateFailed:
    "Could not transcribe that clip — try again after a few seconds of speech.",
  translateDismiss: "Dismiss caption",

  // Archival Travel Postcard
  postcardButton: "Postcard",
  postcardTitle: "Archival Travel Postcard",
  postcardSubtitle:
    "Export a high-DPI snapshot of your current station, solar terminator, and exploration seal.",
  postcardFormatLabel: "Postcard aspect ratio",
  postcardLandscape: "Landscape",
  postcardPortrait: "Portrait",
  postcardPreviewLabel: "Travel postcard preview for {city}",
  postcardCopy: "Copy PNG",
  postcardCopied: "Copied PNG",
  postcardDownload: "Download PNG",

  // BYO M3U / OPML Import (App Store 5.2.3 & custom stations)
  byoImportHeading: "Import custom stations (M3U / OPML)",
  byoImportDisabledDirectoryNotice:
    "Public radio directory is disabled in this build. Paste an M3U or OPML playlist below to tune your own streams.",
  byoImportPlaceholder: "Paste #EXTM3U lines, OPML XML, or stream URLs…",
  byoImportAction: "Import playlist",
  byoImportSuccess: "Imported {count} custom stations.",
  byoImportEmpty: "No valid http(s) stream URLs found.",
  directoryAttribution:
    "Station directory via radio-browser.info (Public Domain)",
});
