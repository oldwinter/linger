// English source messages for the floating Watch PiP window and its native
// context menu (watch-pip-lingerx.html and watch-pip-lingerx/module.ts).
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
import { defineMessages } from "@linger/service-kit/messages";

export const watchPipMessages = defineMessages("watchPip", {
  pageTitle: "LingerX Watch PiP",
  liveStatusDefault: "Browsing…",
  waitingFrame: "Waiting for browser view…",
  takeOverAction: "Take Over",
  openMainAction: "Open in LingerX",
  stopAction: "Stop",
  closeAction: "Close",
  takeOverBannerTitle: "Needs your sign-in or verification",
  privacyVeilTitle: "Sensitive page hidden",
  privacyVeilLogin:
    "Sign-in page hidden for privacy. Switch back to take over.",
  privacyVeilTwoFactor:
    "Verification code hidden for privacy. Switch back to take over.",
  privacyVeilPasskey:
    "Security sign-in hidden for privacy. Switch back to take over.",
  privacyVeilQr: "QR sign-in hidden for privacy. Switch back to take over.",
  privacyVeilCaptcha:
    "Verification challenge paused. Switch back to take over.",
  privacyVeilVault: "Credential fill in progress. Preview hidden for privacy.",
  privacyVeilLocked: "Screen locked. Preview hidden.",
  flightModeTitle: "Flight Mode is on",
  flightModeBody: "External browsing is paused while Flight Mode is active.",
  sessionFallbackLabel: "Browser",
  cuaFallbackLabel: "Desktop App",
  cuaSourceBadge: "Desktop",
  cuaInputYieldNotice: "Paused briefly for input…",
  cuaWatchdogTitle: "Preview delayed",
  cuaWatchdogBody:
    "Screen preview timed out. Click Take Over or Open in LingerX to inspect directly.",
  menuAutoShow: "Auto-show when assistant browses",
  menuAlwaysOnTop: "Keep above other apps",
  menuHideInFullscreen: "Hide while another app is full-screen",
  menuContentProtection: "Protect from screen sharing & recording",
  menuResetPosition: "Reset window position",
});
