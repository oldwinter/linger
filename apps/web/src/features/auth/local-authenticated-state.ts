import type { QueryClient } from "@tanstack/react-query";

import { clearAllActionHomeLocalState } from "@/features/action-home/action-home-mute-store";
import { resetBotFmSession } from "@/features/bot-fm/store";
import { clearLocalDecisionDrafts } from "@/features/helpers/decision-drafts/decision-draft-storage";
import { clearAllRecentDocuments } from "@/features/library/recent-documents-storage";
import { clearLastModelsComputer } from "@/features/local-models/last-models-computer";
import { resetMeetingPlaybackSession } from "@/features/memory/meeting-carry";
import { clearClosedSideChatStack } from "@/features/rooms/archive-reopen-lingerx/closed-side-chat-stack";
import { clearAllChatNoticeDismissals } from "@/features/rooms/chat/chat-notice-dismissal";
import { clearChatUxPreferences } from "@/features/rooms/chat/chat-ux-lingerx/chat-ux-preferences";
import { clearEditTargetRecoveryState } from "@/features/rooms/chat/edit-recovery-lingerx/edit-target-recovery-store";
import { clearAllSyncDeliveryReceipts } from "@/features/rooms/chat/room-message-delivery-receipts";
import { clearReplyTelemetryVisibility } from "@/features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-preference";
import { purgeMessageReplyTelemetry } from "@/features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-store";
import { clearReadAloudRate } from "@/features/rooms/read-aloud-lingerx/read-aloud-preference";
import { stopReadAloud } from "@/features/rooms/read-aloud-lingerx/read-aloud-store";
import { clearSidebarStreamPreferences } from "@/features/rooms/sidebar-stream-lingerx/sidebar-stream-storage";
import { clearAllVoiceCallSummaries } from "@/features/rooms/chat/voice-mode/voice-call-summary-store";
import { invalidateDocumentCopyChecks } from "@/features/rooms/documents/room-document-local-copies";
import { clearAllPocketNoteDrafts } from "@/features/rooms/pocket-notes/pocket-note-draft";
import {
  clearLocalQueuedPromptsStorage,
  clearRoomDrafts,
} from "@/features/rooms/room-drafts";
import { clearTeamHubQueries } from "@/features/rooms/room-queries";
import { clearRoutineProvisioningNotices } from "@/features/rooms/task-sidebar/routine-provisioning-store";
import { clearWorkflowTemplates } from "@/features/rooms/task-sidebar/workflow-template-storage";
import { clearAllSpeakerNames } from "@/features/rooms/voice-control/speaker-names";
import { clearGlobalSearchHistory } from "@/features/search/global-search-recent-storage";
import { clearCommandPalettePins } from "@/features/search/command-palette-lingerx/command-palette-pins-storage";
import { clearAllTeachTaskStorage } from "@/features/teach-task/teach-task-storage";
import { clearAllMeetingCompanionRecaps } from "@/features/voice-companion/meeting-companion-recap-store";
import { clearAllRecentWikiPages } from "@/features/wiki/recent-wiki-pages-storage";
import { clearAllWikiDisplayState } from "@/features/wiki/wiki-display-storage";
import { clearAllWikiRefreshDismissals } from "@/features/wiki/wiki-refresh-dismissal";
import {
  clearAccountPreferenceKeys,
  removePreferenceKeys,
} from "@/lib/local-preference-keys";

const SUNDAY_ZINE_MOMENTS_STORAGE_PREFIX = "lingerx:sunday-zine:moments:";

export function clearLocalAuthenticatedStorage() {
  resetMeetingPlaybackSession();
  resetBotFmSession();
  clearAccountPreferenceKeys();
  removePreferenceKeys([
    SUNDAY_ZINE_MOMENTS_STORAGE_PREFIX,
    "lingerx:tower:outfits:",
    "lingerx:tower:stowed:",
  ]);
  invalidateDocumentCopyChecks();
  clearRoomDrafts();
  clearLocalDecisionDrafts();
  clearWorkflowTemplates();
  clearAllPocketNoteDrafts();
  clearAllSpeakerNames();
  clearGlobalSearchHistory();
  clearCommandPalettePins();
  clearLastModelsComputer();
  clearAllRecentDocuments();
  clearAllRecentWikiPages();
  clearAllWikiDisplayState();
  clearAllChatNoticeDismissals();
  clearChatUxPreferences();
  clearEditTargetRecoveryState();
  clearAllSyncDeliveryReceipts();
  clearLocalQueuedPromptsStorage();
  clearReplyTelemetryVisibility();
  purgeMessageReplyTelemetry();
  stopReadAloud();
  clearReadAloudRate();
  clearSidebarStreamPreferences();
  clearClosedSideChatStack();
  clearAllVoiceCallSummaries();
  clearAllMeetingCompanionRecaps();
  clearAllWikiRefreshDismissals();
  clearAllTeachTaskStorage();
  clearAllActionHomeLocalState();
  clearRoutineProvisioningNotices();
}

export function clearLocalAuthenticatedState(queryClient: QueryClient) {
  clearTeamHubQueries(queryClient);
  queryClient.clear();
  clearLocalAuthenticatedStorage();
}
