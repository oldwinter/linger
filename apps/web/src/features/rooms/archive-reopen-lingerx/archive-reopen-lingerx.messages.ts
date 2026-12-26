import { defineMessages } from "@/i18n/messages";

export const archiveReopenMessages = defineMessages("archiveReopenLingerx", {
  archivedSearchPlaceholder: "Search archived chats…",
  archivedSearchAria: "Search archived conversations",
  archivedSearchToggle: "Filter list",
  archivedSearchClear: "Clear search",
  archivedSearchNoMatches: "No matching archived chats",
  archivedSearchOfflineNotice:
    "Offline — showing local title and summary matches",
  archivedSearchErrorNotice:
    "Message content search unavailable — showing local matches",
  archivedSearchSearching: "Searching messages…",
  reopenClosedSideChat: "Reopen closed side chat",
  reopenClosedSideChatCommandDetail:
    "Restore the last closed side chat · {shortcut}",
  reopenClosedSideChatTopHint: "Last closed: {title}",
  reopenClosedSideChatNoneHint: "No recently closed side chats",
  reopenClosedSideChatSuccess: "Reopened side chat “{title}”",
  reopenClosedSideChatEmpty: "No recently closed side chats to reopen",
  reopenClosedSideChatFailed: "Could not reopen closed side chat.",
  stripOverflowMenuAria: "More side chat options",
});
