import { defineMessages } from "@/i18n/messages";

/**
 * Cross-type global pinned sidebar section and desktop test notification
 * diagnostic copy (K3b). Stored in an isolated LingerX zh-CN shard.
 */
export const globalPinnedAndNotifTestMessages = defineMessages(
  "globalPinnedAndNotifTestLingerx",
  {
    pinSectionToTop: "Pin to top",
    unpinSectionFromTop: "Unpin from top",
    pinnedTypeGroup: "Room",
    pinnedTypeAgent: "Agent",
    pinnedTypeSection: "Section",
    pinnedSectionExpand: "Expand pinned section {name}",
    pinnedSectionCollapse: "Collapse pinned section {name}",
    reorderSectionHandle: "Reorder section {name}",
    reorderSectionHint: "Drag to reorder, or use Up and Down arrow keys",
    sendTestNotification: "Test notification",
    testNotificationTitle: "LingerX test notification",
    testNotificationBody:
      "Desktop notifications are working. New alerts that need your attention will appear here.",
    testResultSent:
      "Test notification sent. If you did not see it, check system Focus or Do Not Disturb settings.",
    testResultSentWhilePaused:
      "Test notification sent, but regular notifications are paused until {time}. Normal reminders stay quiet until you resume.",
    testResultResumeNow: "Resume now",
    testResultPromptDismissed:
      "Notification permission has not been granted yet. Retry and choose Allow in the prompt.",
    testResultRetryPermission: "Retry request",
    testResultDeniedDarwin:
      "Notifications are turned off. Open macOS System Settings › Notifications › LingerX, turn on Allow Notifications, then recheck.",
    testResultDeniedWin32:
      "Notifications are turned off. Open Windows Settings › System › Notifications › LingerX, turn on notifications, then recheck.",
    testResultDeniedLinux:
      "Notifications are turned off. Allow notifications for LingerX in your desktop environment settings, then recheck.",
    testResultDeniedWeb:
      "Notifications are turned off in this browser. Open site settings in the address bar, set Notifications to Allow, then recheck.",
    testResultRecheckPermission: "Recheck permission",
    testResultRecheckGranted:
      "Notification permission is now allowed. Click Test notification to verify delivery.",
    testResultBlocked:
      "The system or browser blocked this test notification. Check Focus or Do Not Disturb settings and retry.",
    testResultRetry: "Retry",
    testResultUnsupported:
      "This browser or environment does not support system desktop notifications.",
  },
);
