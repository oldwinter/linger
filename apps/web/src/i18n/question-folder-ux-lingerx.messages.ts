import { defineMessages } from "./messages";

/**
 * Fork-only copy for Question/Decision Card sticky context strip (Module A)
 * and custom sidebar folder "Needs You" direct-jump badges (Module B).
 */
export const questionFolderUxLingerxMessages = defineMessages(
  "questionFolderUxLingerx",
  {
    expandQuestion: "Expand",
    collapseQuestion: "Collapse",
    backToDraft: "Back to draft",
    stickyQuestionAria: "Question {current} of {total}: {question}. {action}",
    stickySingleQuestionAria: "Question: {question}. {action}",
    questionPreviewLabel: "Full question",
    submitShortcutHint: "{shortcut} to confirm",
    folderNeedsYouAria: {
      one: "Review {count} item needing you in folder {folder}",
      other: "Review {count} items needing you in folder {folder}",
    },
    folderNeedsYouTooltipHeader: {
      one: "{count} item needs your reply",
      other: "{count} items need your reply",
    },
    folderNeedsYouTooltipHelperWaiting: "{name} is waiting for your reply",
    folderNeedsYouTooltipMoreHelpers: "+{count} more waiting",
    folderNeedsYouTooltipJumpHint: "Click to jump directly without expanding",
  },
);
