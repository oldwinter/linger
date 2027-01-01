import { defineMessages } from "@/i18n/messages";

export const arrivalNotificationPositionMessages = defineMessages(
  "arrivalNotificationPosition",
  {
    label: "Notification position",
    description:
      "Choose where new message alerts from Another Me appear inside the window.",
    topRight: "Top right",
    bottomBanner: "Bottom banner",
    moreArrivals: "+{count} more",
    collapseArrivals: "Show fewer",
    totalArrivalsOne: "1 alert",
    totalArrivals: "{count} alerts",
    expandArrivals: "Expand",
    dismissAllArrivals: "Dismiss all {count} alerts",
  },
);
