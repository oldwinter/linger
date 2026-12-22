import { defineMessages } from "@/i18n/messages";

/** Settings › Computers › DeepSeek Harness extension isolation controls. */
export const dshSettingsMessages = defineMessages("deepseekHarness", {
  descriptionDsh: "DeepSeek's coding agent",
  regionLabel: "DeepSeek Harness extension isolation",
  title: "DeepSeek Harness extension isolation",
  toggleLabel: "Allow reusing local DeepSeek extensions",
  toggleAria: "Allow reusing local DeepSeek extensions",
  statusIsolated: "Isolated (default)",
  statusReusing: "Reusing local extensions",
  statusSaving: "Saving…",
  statusLoading: "Loading…",
  statusUnavailable: "Read failed",
  statusOffline: "Offline",
  descIsolated:
    "Runs DeepSeek Harness in a clean isolated environment by default, sharing only your local Skills and sign-in without loading third-party extensions.",
  descReusing:
    "Reusing local DeepSeek extensions directly alongside the assistant without workspace isolation. Turn this off if startup or replies fail to return to clean isolated mode.",
  descLoading:
    "Reading current DeepSeek Harness extension settings from this computer…",
  descUnavailable:
    "Could not confirm whether local DeepSeek extensions are enabled on this computer. Retry to read the live setting before changing it.",
  descOffline:
    "Cannot confirm the current DeepSeek Harness extension setting while this computer is offline.",
  safetyHint:
    "Third-party extensions run directly alongside the assistant without workspace isolation and may affect stability or connection reliability. Changes take effect on the next conversation.",
  offlineHint:
    "This computer is offline. Reconnect it to read or change DeepSeek Harness extension settings.",
  loadFailed:
    "Could not read DeepSeek Harness extension settings from this computer.",
  retryLoad: "Retry",
  saveFailed:
    "Could not save DeepSeek Harness extension settings. Please try again.",
  manageExtensionsLink: "Manage DeepSeek Extensions",
});
