import { defineMessages } from "@/i18n/messages";

/**
 * Unauthenticated read-only Public Garden snapshot viewer and read-only guide
 * panel strings.
 */
export const sharedWikiGardenMessages = defineMessages("sharedWikiGarden", {
  defaultTitle: "Public Garden",
  boundaryBadge: "Public Snapshot Only",
  boundaryHint:
    "Showing frozen, sanitized pages explicitly approved by the owner.",
  snapshotCreatedAt: "Snapshot frozen on {date}",
  pageCount: {
    one: "{count} published page",
    other: "{count} published pages",
  },
  loading: "Loading Public Garden snapshot…",
  unavailableTitle: "Public Garden unavailable",
  unavailableBody:
    "This Public Garden snapshot link is invalid, expired, or has been revoked.",
  pageLoadFailed:
    "Could not load that page right now. Showing the last loaded page.",
  emptySnapshot: "No published pages are included in this snapshot.",
  searchPlaceholder: "Filter pages in this snapshot…",
  searchLabel: "Filter published pages",
  noMatchingPages: "No published pages match this filter.",
  pagesHeading: "Published pages",
  backlinksHeading: "Referenced by",
  themeToggleLight: "Light theme",
  themeToggleDark: "Dark theme",
  guideToggleOpen: "Ask guide",
  guideToggleClose: "Hide guide",
  guideTitle: "Public Garden guide",
  guideBoundaryNotice:
    "Read-only answers grounded strictly in this frozen snapshot. No private memory, chats, or external tools are connected.",
  guideInputLabel: "Ask a question about this Public Garden",
  guideInputPlaceholder: "Ask about topics covered in this snapshot…",
  guideSend: "Ask",
  guideSending: "Checking snapshot…",
  guideCitationsLabel: "Sources in this snapshot",
  guideOpenCitation: "Open {title}",
  guideModeFallbackBadge: "Snapshot excerpt mode",
  guideModeOutOfScopeBadge: "Outside snapshot",
  guideOutOfScopeAnswer:
    "This question is outside the published pages of this Public Garden snapshot, so it cannot be answered from the available content.",
  guideStartersLabel: "Try asking",
  guideStarterOverview: "What is this Public Garden about?",
  guideStarterSummarizePage: "Summarize {title}",
  guideErrorRateLimited:
    "Too many guide questions right now. Wait a moment and try again.",
  guideErrorDisabled:
    "The read-only guide is disabled for this Public Garden snapshot.",
  guideErrorGeneric: "Could not answer right now. Try again in a moment.",
});
