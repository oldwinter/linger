import { defineMessages } from "@/i18n/messages";

export const liveCenterFailureScopeMessages = defineMessages(
  "liveCenterFailureScopeLingerx",
  {
    shown: "{visible} error codes shown.",
    unlisted: {
      one: "Top {visible} error codes shown. {count} failure not listed.",
      other: "Top {visible} error codes shown. {count} failures not listed.",
    },
    withNote: "{summary}. {note}",
  },
);
