import type { QueryClient } from "@tanstack/react-query";

import { clearAllActionHomeLocalState } from "@/features/action-home/action-home-mute-store";
import { resetBotFmSession } from "@/features/bot-fm/store";
import { clearAllRecentDocuments } from "@/features/library/recent-documents-storage";
import { clearLastModelsComputer } from "@/features/local-models/last-models-computer";
import { resetMeetingPlaybackSession } from "@/features/memory/meeting-carry";
import { clearAllChatNoticeDismissals } from "@/features/rooms/chat/chat-notice-dismissal";
import { clearRoomDrafts } from "@/features/rooms/room-drafts";
import { clearTeamHubQueries } from "@/features/rooms/room-queries";
import { clearGlobalSearchHistory } from "@/features/search/global-search-recent-storage";
import { clearAllTeachTaskStorage } from "@/features/teach-task/teach-task-storage";
import { clearAllRecentWikiPages } from "@/features/wiki/recent-wiki-pages-storage";
import { clearAllWikiDisplayState } from "@/features/wiki/wiki-display-storage";
import { clearAllWikiRefreshDismissals } from "@/features/wiki/wiki-refresh-dismissal";
import { clearAccountPreferenceKeys } from "@/lib/local-preference-keys";

export function clearLocalAuthenticatedStorage() {
  resetMeetingPlaybackSession();
  resetBotFmSession();
  clearAccountPreferenceKeys();
  clearRoomDrafts();
  clearGlobalSearchHistory();
  clearLastModelsComputer();
  clearAllRecentDocuments();
  clearAllRecentWikiPages();
  clearAllWikiDisplayState();
  clearAllChatNoticeDismissals();
  clearAllWikiRefreshDismissals();
  clearAllTeachTaskStorage();
  clearAllActionHomeLocalState();
}

export function clearLocalAuthenticatedState(queryClient: QueryClient) {
  clearTeamHubQueries(queryClient);
  queryClient.clear();
  clearLocalAuthenticatedStorage();
}
