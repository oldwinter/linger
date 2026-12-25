import { defineMessages } from "@/i18n/messages";

export const resourceCriticalTopbarMessages = defineMessages(
  "resourceCriticalTopbar",
  {
    capsuleCriticalLabel: "Memory Critical · {memory}",
    capsuleCriticalAriaLabel:
      "Memory critical · {memory} in use · Open memory relief menu",
    actionSnooze: "Hide for 15m",
    popoverSwapLine: "Swap {used}",
    popoverLingerXLine: "LingerX {size}",
  },
);
