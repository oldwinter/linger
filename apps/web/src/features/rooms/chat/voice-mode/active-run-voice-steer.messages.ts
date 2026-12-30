import { defineMessages } from "@/i18n/messages";

export const activeRunVoiceSteerMessages = defineMessages(
  "activeRunVoiceSteer",
  {
    label: "Voice correction ready",
    hint: "Review the transcript before sending it into the active run.",
    placeholder: "Edit the voice correction...",
    send: "Send correction",
    cancel: "Keep as draft",
    sendFailed: "Correction was not sent. Your draft is still available.",
  },
);
