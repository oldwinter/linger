import { defineMessages } from "@/i18n/messages";

/** Settings › Shortcuts: Point & Chat configuration card (Desktop only). */
export const pointChatSettingsMessages = defineMessages("pointChatSettings", {
  title: "Point & Chat",
  description:
    "Point at any UI element or drag a screen region to ask an Agent with live on-screen context.",
  tryNow: "Try Point & Chat now",
  startingSession: "Starting…",
  startFailed: "Could not start Point & Chat.",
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
});
