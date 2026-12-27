import {
  clearArtifactLastViewedHistory,
  hasArtifactLastViewedHistory,
} from "@/features/artifacts/artifact-last-viewed";
import {
  clearBatchRows,
  hasBatchRows,
} from "@/features/agents/batch-rows/batch-storage";
import {
  clearCommitmentLedgers,
  hasCommitmentLedgers,
} from "@/features/commitments/ledger";
import {
  clearHelperSidebarPreferences,
  hasHelperSidebarPreferences,
} from "@/features/helpers/profile";
import {
  clearLocalDecisionDrafts,
  hasLocalDecisionDrafts,
} from "@/features/helpers/decision-drafts/decision-draft-storage";
import {
  clearTemplates,
  hasTemplates,
} from "@/features/library/document-table/templates";
import {
  clearAllRecentDocuments,
  hasRecentDocuments,
} from "@/features/library/recent-documents";
import {
  clearMeetingPlaybackSpeed,
  hasMeetingPlaybackSpeed,
} from "@/features/memory/meeting-playback-speed";
import {
  clearMeetingResume,
  hasMeetingResume,
} from "@/features/memory/meeting-resume";
import {
  clearDesktopNotificationPauses,
  hasDesktopNotificationPauses,
} from "@/features/rooms/desktop-notification-pause";
import { clearLastRooms, hasLastRoom } from "@/features/rooms/last-room";
import { clearRoomDrafts, hasRoomDrafts } from "@/features/rooms/room-drafts";
import {
  clearRoomDeckPreferences,
  hasRoomDeckPreferences,
} from "@/features/rooms/room-deck/room-deck-preferences";
import {
  clearRoomMentionPreferences,
  hasRoomMentionPreferences,
} from "@/features/rooms/room-mention-snooze";
import { clearRoomSnoozes, hasRoomSnoozes } from "@/features/rooms/room-snooze";
import {
  clearRoomUnreadFilter,
  hasRoomUnreadFilter,
} from "@/features/rooms/room-unread-filter";
import {
  clearPrimaryNavPreferences,
  hasPrimaryNavPreferences,
} from "@/features/rooms/primary-navigation/primary-nav-storage";
import {
  clearRoomSidebarOrganization,
  hasRoomSidebarOrganization,
} from "@/features/rooms/sidebar-organization/sidebar-organization-storage";
import {
  clearWorkflowTemplates,
  hasWorkflowTemplates,
} from "@/features/rooms/task-sidebar/workflow-template-storage";
import {
  clearGlobalSearchHistory,
  hasGlobalSearchHistory,
} from "@/features/search/global-search-recent";
import {
  clearRehearsalCases,
  hasRehearsalCases,
} from "@/features/skills/rehearsal/cases";
import {
  clearAllRecentSkills,
  hasRecentSkills,
} from "@/features/skills/skill-recent-storage";
import type { TeamHubActor } from "@/features/teamhub/teamhub-types";
import {
  clearAllRecentWikiPages,
  hasRecentWikiPages,
} from "@/features/wiki/recent-wiki-pages";
import {
  clearProfileReviewCards,
  hasProfileReviewCards,
} from "@/features/review-cards/profile-review-cards";
import {
  clearHandoffBriefPreferences,
  hasHandoffBriefPreferences,
} from "@/features/rooms/action-center/handoff-brief-storage";
import {
  clearChatUxPreferences,
  hasChatUxPreferences,
} from "@/features/rooms/chat/chat-ux-lingerx/chat-ux-preferences";
import {
  clearCodeWrapPreference,
  hasCodeWrapPreference,
} from "@/features/rooms/chat/code-table-ux-lingerx/code-wrap-preference";
import {
  clearSendShortcutPreference,
  hasSendShortcutPreference,
} from "@/features/rooms/chat/composer-writing-ux-lingerx/send-shortcut-preference";
import {
  clearReplyTelemetryVisibility,
  hasReplyTelemetryVisibility,
} from "@/features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-preference";
import {
  clearReadAloudRate,
  hasReadAloudRate,
} from "@/features/rooms/read-aloud-lingerx/read-aloud-preference";
import {
  clearCommandPalettePins,
  hasCommandPalettePins,
} from "@/features/search/command-palette-lingerx/command-palette-pins-storage";
import {
  clearSidebarStreamPreferences,
  hasSidebarStreamPreferences,
} from "@/features/rooms/sidebar-stream-lingerx/sidebar-stream-storage";
import {
  clearRememberedAgentModelReasoningEfforts,
  hasRememberedAgentModelReasoningEfforts,
} from "@/features/rooms/members/model-reasoning-effort-memory";
import {
  clearHtmlViewportPreferences,
  hasHtmlViewportPreferences,
} from "@/features/rooms/files/html-artifact-workbench-lingerx/html-viewport-preference";

export type BrowserActors = readonly TeamHubActor[] | undefined;

export interface BrowserPreference {
  /** What Clear removes, in the section's own words. */
  label: string;
  /** The feature module that owns the store, relative to `src/`. */
  module: string;
  hasAnything: (actors: BrowserActors) => boolean;
  clear: (actors: BrowserActors) => void;
}

/**
 * Every preference this app stores only in this browser. Session, token, and
 * identity keys stay out, so this list can never sign anyone out or change
 * what TeamHub holds.
 */
export const browserPreferences: readonly BrowserPreference[] = [
  {
    clear: clearBatchRows,
    hasAnything: hasBatchRows,
    label: "Agent tables and results",
    module: "features/agents/batch-rows/batch-storage.ts",
  },
  {
    clear: clearLastRooms,
    hasAnything: hasLastRoom,
    label: "Last opened room",
    module: "features/rooms/last-room.ts",
  },
  {
    clear: clearHandoffBriefPreferences,
    hasAnything: hasHandoffBriefPreferences,
    label: "Handoff brief drafts and review state",
    module: "features/rooms/action-center/handoff-brief-storage.ts",
  },
  {
    clear: clearRoomDrafts,
    hasAnything: hasRoomDrafts,
    label: "Composer drafts",
    module: "features/rooms/room-drafts.ts",
  },
  {
    clear: clearCommitmentLedgers,
    hasAnything: hasCommitmentLedgers,
    label: "Local commitments and quoted excerpts",
    module: "features/commitments/ledger.ts",
  },
  {
    clear: clearRoomDeckPreferences,
    hasAnything: hasRoomDeckPreferences,
    label: "Room discovery stage style and audio",
    module: "features/rooms/room-deck/room-deck-preferences.ts",
  },
  {
    clear: clearRoomMentionPreferences,
    hasAnything: hasRoomMentionPreferences,
    label: "Room mention snoozes and mutes",
    module: "features/rooms/room-mention-snooze.ts",
  },
  {
    clear: clearRoomSnoozes,
    hasAnything: hasRoomSnoozes,
    label: "Snoozed Rooms",
    module: "features/rooms/room-snooze.ts",
  },
  {
    clear: clearRoomUnreadFilter,
    hasAnything: hasRoomUnreadFilter,
    label: "Room list filter",
    module: "features/rooms/room-unread-filter.ts",
  },
  {
    clear: clearPrimaryNavPreferences,
    hasAnything: hasPrimaryNavPreferences,
    label: "Left navigation order and visibility",
    module: "features/rooms/primary-navigation/primary-nav-storage.ts",
  },
  {
    clear: clearRoomSidebarOrganization,
    hasAnything: hasRoomSidebarOrganization,
    label: "Room list order and sections",
    module:
      "features/rooms/sidebar-organization/sidebar-organization-storage.ts",
  },
  {
    clear: clearWorkflowTemplates,
    hasAnything: () => hasWorkflowTemplates(),
    label: "Workflow templates",
    module: "features/rooms/task-sidebar/workflow-template-storage.ts",
  },
  {
    clear: clearHelperSidebarPreferences,
    hasAnything: hasHelperSidebarPreferences,
    label: "Helper list grouping",
    module: "features/helpers/profile.ts",
  },
  {
    clear: clearLocalDecisionDrafts,
    hasAnything: hasLocalDecisionDrafts,
    label: "Decision drafts",
    module: "features/helpers/decision-drafts/decision-draft-storage.ts",
  },
  {
    clear: clearDesktopNotificationPauses,
    hasAnything: hasDesktopNotificationPauses,
    label: "Desktop notification pause",
    module: "features/rooms/desktop-notification-pause.ts",
  },
  {
    clear: clearGlobalSearchHistory,
    hasAnything: hasGlobalSearchHistory,
    label: "Recent searches",
    module: "features/search/global-search-recent.ts",
  },
  {
    clear: clearAllRecentDocuments,
    hasAnything: hasRecentDocuments,
    label: "Recently opened documents",
    module: "features/library/recent-documents.ts",
  },
  {
    clear: clearTemplates,
    hasAnything: hasTemplates,
    label: "Document table templates",
    module: "features/library/document-table/templates.ts",
  },
  {
    clear: clearMeetingResume,
    hasAnything: hasMeetingResume,
    label: "Meeting listening positions",
    module: "features/memory/meeting-resume.ts",
  },
  {
    clear: clearMeetingPlaybackSpeed,
    hasAnything: hasMeetingPlaybackSpeed,
    label: "Meeting playback speed",
    module: "features/memory/meeting-playback-speed.ts",
  },
  {
    clear: clearAllRecentWikiPages,
    hasAnything: hasRecentWikiPages,
    label: "Recently opened Wiki pages",
    module: "features/wiki/recent-wiki-pages.ts",
  },
  {
    clear: clearProfileReviewCards,
    hasAnything: hasProfileReviewCards,
    label: "Profile review cards",
    module: "features/review-cards/profile-review-cards.ts",
  },
  {
    clear: clearAllRecentSkills,
    hasAnything: hasRecentSkills,
    label: "Recently used Skills",
    module: "features/skills/skill-recent-storage.ts",
  },
  {
    clear: clearRehearsalCases,
    hasAnything: hasRehearsalCases,
    label: "Skill test cases for this account",
    module: "features/skills/rehearsal/cases.ts",
  },
  {
    clear: clearReplyTelemetryVisibility,
    hasAnything: hasReplyTelemetryVisibility,
    label: "Reply inference stats display",
    module:
      "features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-preference.ts",
  },
  {
    clear: clearReadAloudRate,
    hasAnything: hasReadAloudRate,
    label: "Read aloud playback speed",
    module: "features/rooms/read-aloud-lingerx/read-aloud-preference.ts",
  },
  {
    clear: clearChatUxPreferences,
    hasAnything: hasChatUxPreferences,
    label: "Chat streaming scroll and input height",
    module: "features/rooms/chat/chat-ux-lingerx/chat-ux-preferences.ts",
  },
  {
    clear: clearCodeWrapPreference,
    hasAnything: hasCodeWrapPreference,
    label: "Code block line wrapping",
    module: "features/rooms/chat/code-table-ux-lingerx/code-wrap-preference.ts",
  },
  {
    clear: clearSendShortcutPreference,
    hasAnything: hasSendShortcutPreference,
    label: "Message send shortcut",
    module:
      "features/rooms/chat/composer-writing-ux-lingerx/send-shortcut-preference.ts",
  },
  {
    clear: clearCommandPalettePins,
    hasAnything: hasCommandPalettePins,
    label: "Pinned command palette actions",
    module:
      "features/search/command-palette-lingerx/command-palette-pins-storage.ts",
  },
  {
    clear: clearSidebarStreamPreferences,
    hasAnything: hasSidebarStreamPreferences,
    label: "Sidebar view mode and visible sections",
    module: "features/rooms/sidebar-stream-lingerx/sidebar-stream-storage.ts",
  },
  {
    clear: clearRememberedAgentModelReasoningEfforts,
    hasAnything: hasRememberedAgentModelReasoningEfforts,
    label: "Remembered thinking depth per Agent and model",
    module: "features/rooms/members/model-reasoning-effort-memory.ts",
  },
  {
    clear: clearArtifactLastViewedHistory,
    hasAnything: hasArtifactLastViewedHistory,
    label: "Last-viewed artifact versions",
    module: "features/artifacts/artifact-last-viewed.ts",
  },
  {
    clear: clearHtmlViewportPreferences,
    hasAnything: hasHtmlViewportPreferences,
    label: "HTML preview viewport presets",
    module:
      "features/rooms/files/html-artifact-workbench-lingerx/html-viewport-preference.ts",
  },
];
