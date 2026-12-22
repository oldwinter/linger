import { defineMessages } from "@/i18n/messages";

/**
 * Copy for the gentle output-limit truncation notice and one-click Continue
 * action rendered beneath truncated Assistant replies.
 */
export const truncationContinueMessages = defineMessages(
  "truncationContinueLingerx",
  {
    title: "Output limit reached — reply was truncated",
    hintLocal:
      "For local models, you can increase the context or output budget in model settings.",
    hintRemote: "Click Continue to resume right from where the reply stopped.",
    continueButton: "Continue",
    continuingButton: "Continuing…",
    continueButtonAria: "Continue generating the truncated reply",
    regionAria: "Truncated reply notice",
    readonlyBadge: "Output limit reached — reply was truncated",
    disabledRunning: "Assistant is currently replying",
    disabledArchived: "Conversation is archived",
    disabledReadonly: "This conversation is read-only",
    disabledAgentUnavailable: "Assistant is currently unavailable",
    disabledAuthorLeft: "Assistant is no longer in this conversation",
    sendFailed: "Could not send continuation request. Please try again.",
    continuePrompt:
      "Please continue from where your previous response was cut off, without repeating what you already wrote.",
  },
);
