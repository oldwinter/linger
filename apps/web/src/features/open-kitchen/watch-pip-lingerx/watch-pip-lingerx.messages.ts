// Web UI messages for floating Watch PiP triggers and preference controls
// (Alma A9 Phase 1).
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
import { defineMessages } from "@/i18n/messages";

export const watchPipWebMessages = defineMessages("watchPipWeb", {
  popOutButton: "Watch in PiP",
  popOutAria: "Open floating Watch PiP window",
  minimizeToPipButton: "Minimize to PiP",
  minimizeToPipAria: "Minimize live browser view to floating PiP window",
  settingsHeading: "Floating Watch PiP",
  settingsSubtitle:
    "Keep a compact floating preview visible while you work in other apps. Sensitive sign-in and verification pages stay hidden automatically.",
  autoShowLabel: "Auto-show when assistant browses",
  autoShowDescription:
    "Automatically float the preview window when LingerX is in the background.",
  alwaysOnTopLabel: "Keep above other apps",
  alwaysOnTopDescription:
    "Stay visible above other apps across spaces. Turn off to show only in front of LingerX.",
  hideInFullscreenLabel: "Hide while another app is full-screen",
  hideInFullscreenDescription:
    "Stay tucked away whenever you enter full-screen mode in another app.",
  contentProtectionLabel: "Protect from screen sharing & recording",
  contentProtectionDescription:
    "Prevent the floating watch window from appearing in screen recordings or video calls.",
  resetPositionButton: "Reset window position",
  resetPositionDone: "Window position reset",
  saveFailed: "Couldn't update floating window settings. Try again.",
});
