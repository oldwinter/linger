import { defineMessages } from "@/i18n/messages";

export const cuaHumanTakeoverMessages = defineMessages("cuaHumanTakeover", {
  sectionTitle: "Human control & auto-pause",
  toggleLabel: "Auto-pause computer control on mouse or keyboard input",
  toggleDescription:
    "Pause computer control right away whenever you move the mouse or press a key, so the assistant never fights you for the cursor.",
  delayLabel: "Auto-resume after you stop",
  delay2s: "2s",
  delay3sDefault: "3s (Default)",
  delay5s: "5s",
  delay10s: "10s",
  delayManualOnly: "Manual resume only",
  delayAutoHint:
    "Moving the mouse or typing resets the countdown. The assistant refreshes what is on screen before continuing.",
  delayManualHint: "Automation stays paused until you choose Resume now.",
  privacyNote:
    "Only notices that you are moving the mouse or typing. Never records what you type or click, and stays entirely on this computer.",
  unavailableWebNotice:
    "Available only in the desktop app on this computer. Open the desktop app to adjust auto-pause settings.",
  unavailableRemoteNotice:
    "This setting only controls the local computer running the desktop app and cannot be changed for a remote computer.",
  unavailableConnectingNotice:
    "Connecting to the local computer service. Controls will unlock as soon as this computer is ready.",
  listenerDegradedNotice:
    "Mouse and keyboard detection may respond slightly slower on this computer. Check Accessibility permissions for instant pausing.",
  listenerUnavailableNotice:
    "Cannot detect your mouse or keyboard right now, so the assistant will not auto-pause. Check system permissions or restart the desktop app.",
  saveError:
    "Could not confirm this setting change. Kept your previous setting; try again.",
  bannerAriaLabel: "Computer control auto-pause status",
  bannerCountdownCopy:
    "You're using the computer — assistant paused · Resuming in {remaining}s ({delay}s idle)",
  bannerManualCopy:
    "You're using the computer — assistant paused · Resume whenever you're ready",
  bannerResumingCopy: "Refreshing screen before resuming\u2026",
  bannerProgressAria: "Auto-resume countdown",
  bannerResumeNowAction: "Resume now",
  bannerKeepControlAction: "Keep control",
  bannerStopControlAction: "Stop control",
  bannerInputPointer: "Mouse movement detected",
  bannerInputKeyboard: "Keyboard activity detected",
  bannerInputScroll: "Scroll activity detected",
  bannerListenerDegradedHint:
    "Mouse and keyboard detection may respond slightly slower on this computer.",
  bannerListenerUnavailableCopy:
    "Cannot detect your mouse or keyboard right now, so the assistant will not auto-pause. Check system permissions.",
  bannerListenerSlowRunningCopy:
    "Mouse and keyboard detection may respond slightly slower right now. Check Accessibility permissions or stop manually anytime.",
  controlError: "Could not update control state right now. Try again.",
  capsuleAriaLabel: "Suggested takeover workaround",
  capsuleRememberAction: "Remember this workaround",
  capsuleDismissAction: "Don't remember",
  capsulePrivacyHint:
    "Saved locally only if you confirm \u00b7 0 keystrokes recorded",
  capsuleRememberedToast: "Workaround saved locally for this window.",
  capsuleActionError: "Could not update this workaround right now. Try again.",
  hintsManageToggleShow: "Manage remembered workarounds",
  hintsManageToggleHide: "Hide remembered workarounds",
  hintsManageDescription:
    "Window-level workarounds you explicitly saved after stepping in (up to 50 per workspace, local only).",
  hintsLoading: "Loading remembered workarounds\u2026",
  hintsEmpty:
    "No remembered workarounds yet. Nothing is saved unless you choose Remember after taking over.",
  hintsClearAllAction: "Clear all",
  hintsDeleteAria: "Remove workaround: {hint}",
  hintsUsedCount: "Reused {count}\u00d7",
  hintsLoadError: "Could not load remembered workarounds right now.",
  hintsDeleteError: "Could not remove that workaround right now. Try again.",
});
