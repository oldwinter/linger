import { defineMessages } from "@/i18n/messages";

/**
 * Bilingual copy for LingerX Package C reading-flow prompt folding and
 * unified activity timeline summaries.
 */
export const readingFlowMessages = defineMessages("readingFlowLingerx", {
  showMore: "Show more",
  showLess: "Show less",
  expandPromptAria: "Expand full message",
  collapsePromptAria: "Collapse message",
  toolCallsCount: {
    one: "{count} tool call",
    other: "{count} tool calls",
  },
});
