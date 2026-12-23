import { defineMessages } from "@/i18n/messages";

/**
 * Fork-only copy for the quiet right-edge Chat History Rail, quick-preview
 * popover, mobile drawer, and return-to-position capsule.
 */
export const chatHistoryRailMessages = defineMessages(
  "chatHistoryRailLingerx",
  {
    heading: "Prompt history",
    railAriaLabel: "Prompt history",
    openButtonAria: "Open prompt history ({count})",
    openButtonTooltip: "Prompt history ({shortcut})",
    closeButtonAria: "Close prompt history",
    searchPlaceholder: "Filter prompts in this chat…",
    searchAriaLabel: "Filter prompts in this chat",
    clearSearchAria: "Clear filter",
    emptyMatches: "No matching prompts",
    emptyMatchesHint: "Try another keyword or clear the filter.",
    countFiltered: "{shown} / {total}",
    jumpToPromptAria: "Jump to prompt {index}: {preview}",
    currentInViewLabel: "In view",
    imageFallback: "[Image]",
    imagesFallback: "[Image] ×{count}",
    attachmentMultipleFallback: "{filename} +{count}",
    emptyMessageFallback: "[Message]",
    returnToPrevious: "Back to where you were",
    returnToPreviousAria: "Back to where you were",
    justNow: "Just now",
    minutesAgo: "{count}m ago",
    hoursAgo: "{count}h ago",
    todayAt: "Today {time}",
    yesterdayAt: "Yesterday {time}",
  },
);
