import { defineMessages } from "@/i18n/messages";

export const desktopUpdatesSettingsMessages = defineMessages(
  "desktopUpdatesSettings",
  {
    autoInstallFailed: "Could not update automatic install setting. Try again.",
    autoInstallHint:
      "Install verified updates automatically once running tasks and voice sessions stay idle for 10 seconds.",
    autoInstallLabel: "Auto-install updates when idle",
    cancelWaiting: "Cancel waiting",
    title: "Updates",
    updateNow: "Update now",
    waitingForIdle:
      "Waiting for running tasks to become idle before automatically updating to {version}.",
    waitingForIdleServices:
      "Waiting for running tasks to become idle before automatically updating services.",
  },
);
