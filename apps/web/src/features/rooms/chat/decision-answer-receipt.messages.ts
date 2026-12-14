import { defineMessages } from "@/i18n/messages";

/**
 * UI copy for the structured user confirmation receipt bubble shown after a
 * Decision Question Card is answered.
 */
export const decisionAnswerReceiptMessages = defineMessages(
  "decisionAnswerReceipt",
  {
    answered: "Answered",
    expandMore: "Show {count} more",
    noAnswer: "No answer",
    noteLabel: "Note:",
    receiptLabel: "Your answer receipt",
    receiptLabelByActor: "{name}'s answer receipt",
    selectedCount: "{count} selected",
    showLess: "Show less",
  },
);
