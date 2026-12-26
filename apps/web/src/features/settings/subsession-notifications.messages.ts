import { defineMessages } from "@/i18n/messages";

export const subsessionNotificationsMessages = defineMessages(
  "subsessionNotifications",
  {
    toggleLabel: "Sub-session completion notifications",
    toggleDescription:
      "Keep automatic background sub-tasks quiet when they finish or fail, letting the main conversation report back; approvals and questions always notify immediately.",
    saveFailed: "Could not save this notification preference. Try again.",
  },
);
