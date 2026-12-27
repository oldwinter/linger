import { defineMessages } from "@/i18n/messages";

export const temporaryChatMessages = defineMessages("ephemeralChatLingerx", {
  title: "Temporary chat",
  start: "Start a temporary chat",
  detail: "Ask without saving to history or memory",
  clear: "End and clear",
  cleared: "Chat cleared",
  empty: "What would you like to ask?",
  hint: "This chat disappears when you leave or refresh. It won’t appear in history, search, or memory.",
  local:
    "You’re using a local model. The conversation stays on this computer and clears when you close it.",
  remoteLocal:
    "The local model runs on your connected Computer. Messages travel to that Computer and clear when you leave.",
  cloud:
    "LingerX keeps no local history or memory of this chat. Your messages still go to the selected cloud model provider for processing.",
  blocked:
    "Air-Gapped Mode blocks cloud models. Choose a local model to continue.",
  switchLocal: "Switch to a local model",
  setup: "Set up a local model",
  locked: "End and clear before changing models.",
  model: "Model",
  localModel: "Local · {name}",
  cloudModel: "Cloud · {name}",
  loading: "Looking for models…",
  unavailable:
    "No eligible models found. Connect your Computer and configure a local or BYOK model.",
  retry: "Try again",
  placeholder: "Type a temporary message…",
  send: "Send",
  sendHint: "Send ({shortcut})",
  stop: "Stop generation",
  stopped: "Generation stopped",
  scrollToBottom: "Scroll to bottom",
  copy: "Copy",
  copied: "Copied",
  copyReply: "Copy reply",
  copiedReply: "Copied reply",
  copyFailed: "Could not copy",
  clearConfirmTitle: "End and clear temporary chat?",
  clearConfirmDescription:
    "All messages in this temporary session will be cleared immediately and cannot be recovered.",
  clearConfirmAction: "End and clear",
  thinking: "Answering…",
  failed: "The reply was interrupted. Your message is ready to retry.",
  limit:
    "This conversation has reached its limit. End and clear to start again.",
});
