import { defineMessages } from "@/i18n/messages";

export const sideChatClarityMessages = defineMessages("sideChatClarity", {
  recapPreviewHeadingAuto: "Preview for {target}",
  recapPreviewHeadingCustom: "Your edited takeaway for {target}",
  recapPreviewRegionAria: "Main chat recap preview",
  recapPrefillAction: "Use as draft",
  recapPrefillAria: "Fill the takeaway box with this suggested summary",
  recapSourceAgentReply: "From latest reply",
  recapSourceRecentTurns: "From recent messages",
  recapSourceLatestSummary: "From latest message",
  recapPreviewEmptyHint:
    "No messages are loaded locally yet. Leave blank to summarize automatically, or write a takeaway below.",
  autoTitleRedactedPlaceholder: "[hidden]",
});
