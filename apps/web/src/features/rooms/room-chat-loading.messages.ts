import { defineMessages } from "@/i18n/messages";

/**
 * Loading copy for the initial Room chat skeleton. Shares the `chat` namespace
 * and stays split from `room-surface.messages.ts` so the full Room chrome copy
 * stays off the initial entry bundle.
 */
export const roomChatLoadingMessages = defineMessages("chat", {
  loadingConversation: "Loading conversation",
  loadingConversationStatus: "Loading conversation…",
});
