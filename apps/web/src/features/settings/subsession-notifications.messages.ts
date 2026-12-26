import { defineMessages } from "@/i18n/messages";

export const subsessionNotificationsMessages = defineMessages(
  "subsessionNotifications",
  {
    toggleLabel: "Sub-session completion notifications",
    toggleDescription:
      "Off by default to keep automatic background sub-tasks quiet while the main conversation reports back. Turn on to receive completion and failure notifications; approvals and questions always notify immediately.",
    saveFailed: "Could not save this notification preference. Try again.",
  },
);
