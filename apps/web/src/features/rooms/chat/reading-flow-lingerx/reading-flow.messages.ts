import { defineMessages } from "@/i18n/messages";

/**
 * Bilingual copy for LingerX Package C reading-flow prompt folding and
 * unified collapsed activity timeline summaries.
 */
export const readingFlowMessages = defineMessages("readingFlowLingerx", {
  showMore: "Show more",
  showLess: "Show less",
  expandPromptAria: "Expand full message",
  collapsePromptAria: "Collapse message",
  thoughtDurationSeconds: "Thought for {seconds}s",
  thoughtDurationMinutesSeconds: "Thought for {minutes}m {seconds}s",
  toolCallsCount: {
    one: "{count} tool call",
    other: "{count} tool calls",
  },
  stepsCount: {
    one: "{count} step",
    other: "{count} steps",
  },
  thoughtSummaryWithTools: "{thought} · {tools}",
});
