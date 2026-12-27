import { useEffect, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { artifactDiffExportMessages } from "@/features/artifacts/artifact-diff-export.messages";
import { subscribeArtifactLastViewed } from "@/features/artifacts/artifact-last-viewed";
import { subscribeBatchRows } from "@/features/agents/batch-rows/batch-storage";
import { subscribeCommitmentLedgers } from "@/features/commitments/ledger";
import { subscribeHelperSidebarPreferences } from "@/features/helpers/profile";
import { subscribeLocalDecisionDrafts } from "@/features/helpers/decision-drafts/decision-draft-storage";
import { subscribeTemplates } from "@/features/library/document-table/templates";
import { subscribeRecentDocuments } from "@/features/library/recent-documents";
import { subscribeMeetingPlaybackSpeed } from "@/features/memory/meeting-playback-speed";
import { subscribeMeetingResume } from "@/features/memory/meeting-resume";
import { subscribeDesktopNotificationPause } from "@/features/rooms/desktop-notification-pause";
import { subscribeLastRoom } from "@/features/rooms/last-room";
import { subscribeRoomComposerDrafts } from "@/features/rooms/room-drafts";
import { subscribeRoomDeckPreferences } from "@/features/rooms/room-deck/room-deck-preferences";
import { subscribeRoomMentionPreferences } from "@/features/rooms/room-mention-snooze";
import { subscribeRoomSnooze } from "@/features/rooms/room-snooze";
import { subscribeRoomUnreadFilter } from "@/features/rooms/room-unread-filter";
import { subscribePrimaryNavPreferences } from "@/features/rooms/primary-navigation/primary-nav-storage";
import { subscribeRoomSidebarOrganization } from "@/features/rooms/sidebar-organization/sidebar-organization-storage";
import { subscribeWorkflowTemplates } from "@/features/rooms/task-sidebar/workflow-template-storage";
import { subscribeGlobalSearchHistory } from "@/features/search/global-search-recent";
import { subscribeHandoffBriefPreferences } from "@/features/rooms/action-center/handoff-brief-storage";
import { subscribeRehearsalCases } from "@/features/skills/rehearsal/cases";
import { subscribeRecentSkills } from "@/features/skills/skill-recent-storage";
import { subscribeRecentWikiPages } from "@/features/wiki/recent-wiki-pages";
import { subscribeProfileReviewCards } from "@/features/review-cards/profile-review-cards";
import { chatUxMessages } from "@/features/rooms/chat/chat-ux-lingerx/chat-ux-lingerx.messages";
import { subscribeChatUxPreferences } from "@/features/rooms/chat/chat-ux-lingerx/chat-ux-preferences";
import { codeTableUxMessages } from "@/features/rooms/chat/code-table-ux-lingerx/code-table-ux-lingerx.messages";
import { subscribeCodeWrapPreference } from "@/features/rooms/chat/code-table-ux-lingerx/code-wrap-preference";
import { composerWritingUxMessages } from "@/features/rooms/chat/composer-writing-ux-lingerx/composer-writing-ux.messages";
import { subscribeSendShortcutPreference } from "@/features/rooms/chat/composer-writing-ux-lingerx/send-shortcut-preference";
import { subscribeReplyTelemetryVisibility } from "@/features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-preference";
import { replyTelemetryMessages } from "@/features/rooms/chat/reply-telemetry-lingerx/reply-telemetry.messages";
import { subscribeReadAloudRate } from "@/features/rooms/read-aloud-lingerx/read-aloud-preference";
import { readAloudMessages } from "@/features/rooms/read-aloud-lingerx/read-aloud.messages";
import { commandPaletteLingerxMessages } from "@/features/search/command-palette-lingerx/command-palette-lingerx.messages";
import { subscribeCommandPalettePins } from "@/features/search/command-palette-lingerx/command-palette-pins-storage";
import { sidebarStreamMessages } from "@/features/rooms/sidebar-stream-lingerx/sidebar-stream.messages";
import { subscribeSidebarStreamPreferences } from "@/features/rooms/sidebar-stream-lingerx/sidebar-stream-storage";
import { subscribeRememberedAgentModelReasoningEfforts } from "@/features/rooms/members/model-reasoning-effort-memory";
import { htmlArtifactWorkbenchMessages } from "@/features/rooms/files/html-artifact-workbench-lingerx/html-artifact-workbench.messages";
import { subscribeHtmlViewportPreferences } from "@/features/rooms/files/html-artifact-workbench-lingerx/html-viewport-preference";
import { b14aModelCalmExportMessages } from "@/i18n/b14a-model-calm-export.messages";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { accountSettingsMessages as m } from "./account-settings.messages";
import { browserPreferences, type BrowserActors } from "./browser-preferences";

const browserPreferenceLabels: Readonly<Record<string, Message<string>>> = {
  "features/agents/batch-rows/batch-storage.ts": m.prefAgentTables,
  "features/rooms/last-room.ts": m.prefLastOpenedRoom,
  "features/rooms/action-center/handoff-brief-storage.ts": m.prefHandoffBrief,
  "features/rooms/room-drafts.ts": m.prefComposerDrafts,
  "features/commitments/ledger.ts": m.prefCommitmentLedgers,
  "features/rooms/room-deck/room-deck-preferences.ts":
    m.prefRoomDeckPreferences,
  "features/rooms/room-mention-snooze.ts": m.prefRoomMentionPreferences,
  "features/rooms/room-snooze.ts": m.prefSnoozedRooms,
  "features/rooms/room-unread-filter.ts": m.prefRoomListFilter,
  "features/rooms/primary-navigation/primary-nav-storage.ts":
    m.prefPrimaryNavigation,
  "features/rooms/sidebar-organization/sidebar-organization-storage.ts":
    m.prefRoomSidebarOrganization,
  "features/rooms/task-sidebar/workflow-template-storage.ts":
    m.prefWorkflowTemplates,
  "features/helpers/profile.ts": m.prefHelperSidebar,
  "features/helpers/decision-drafts/decision-draft-storage.ts":
    m.prefDecisionDrafts,
  "features/rooms/desktop-notification-pause.ts":
    m.prefDesktopNotificationPause,
  "features/search/global-search-recent.ts": m.prefRecentSearches,
  "features/library/recent-documents.ts": m.prefRecentDocuments,
  "features/library/document-table/templates.ts": m.prefDocumentTableTemplates,
  "features/memory/meeting-resume.ts": m.prefMeetingResume,
  "features/memory/meeting-playback-speed.ts": m.prefMeetingPlaybackSpeed,
  "features/wiki/recent-wiki-pages.ts": m.prefRecentWikiPages,
  "features/review-cards/profile-review-cards.ts": m.prefProfileReviewCards,
  "features/skills/skill-recent-storage.ts": m.prefRecentSkills,
  "features/skills/rehearsal/cases.ts": m.prefSkillCases,
  "features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-preference.ts":
    replyTelemetryMessages.browserPreferenceLabel,
  "features/rooms/read-aloud-lingerx/read-aloud-preference.ts":
    readAloudMessages.browserPreferenceLabel,
  "features/rooms/chat/chat-ux-lingerx/chat-ux-preferences.ts":
    chatUxMessages.browserPreferenceLabel,
  "features/rooms/chat/code-table-ux-lingerx/code-wrap-preference.ts":
    codeTableUxMessages.browserPreferenceLabel,
  "features/rooms/chat/composer-writing-ux-lingerx/send-shortcut-preference.ts":
    composerWritingUxMessages.browserPreferenceLabel,
  "features/search/command-palette-lingerx/command-palette-pins-storage.ts":
    commandPaletteLingerxMessages.browserPreferenceLabel,
  "features/rooms/sidebar-stream-lingerx/sidebar-stream-storage.ts":
    sidebarStreamMessages.browserPreferenceLabel,
  "features/rooms/members/model-reasoning-effort-memory.ts":
    b14aModelCalmExportMessages.browserPreferenceLabel,
  "features/artifacts/artifact-last-viewed.ts":
    artifactDiffExportMessages.browserPreferenceLabel,
  "features/rooms/files/html-artifact-workbench-lingerx/html-viewport-preference.ts":
    htmlArtifactWorkbenchMessages.browserPreferenceLabel,
};

/**
 * The one place that drops the preferences this browser keeps on its own. It
 * asks first, reports the outcome, and leaves the Session, the Account, and
 * everything on TeamHub alone.
 */
export function BrowserPreferencesSettings({
  actors,
}: {
  actors: BrowserActors;
}) {
  const t = useT();
  const headingId = useId();
  const [stored, setStored] = useState(() => holdsAnything(actors));
  const [requestedFor, setRequestedFor] = useState<BrowserActors | null>(null);
  const confirming = requestedFor !== null && requestedFor === actors;
  const [result, setResult] = useState<"cleared" | "failed">();

  // Preferences written elsewhere in this tab or another keep the Clear
  // action's availability honest without the person leaving the page.
  useEffect(() => {
    const refresh = () => setStored(holdsAnything(actors));
    const stops = [
      subscribeBatchRows(refresh),
      subscribeLastRoom(refresh),
      subscribeHandoffBriefPreferences(refresh),
      subscribeRoomComposerDrafts(refresh),
      subscribeCommitmentLedgers(refresh),
      subscribeRoomDeckPreferences(refresh),
      subscribeRoomMentionPreferences(refresh),
      subscribeRoomSnooze(refresh),
      subscribeRoomUnreadFilter(refresh),
      subscribePrimaryNavPreferences(refresh),
      subscribeRoomSidebarOrganization(refresh),
      subscribeWorkflowTemplates(refresh),
      subscribeHelperSidebarPreferences(refresh),
      subscribeLocalDecisionDrafts(refresh),
      subscribeDesktopNotificationPause(refresh),
      subscribeGlobalSearchHistory(refresh),
      subscribeRecentDocuments(refresh),
      subscribeTemplates(refresh),
      subscribeMeetingResume(refresh),
      subscribeMeetingPlaybackSpeed(refresh),
      subscribeRecentWikiPages(refresh),
      subscribeProfileReviewCards(refresh),
      subscribeRecentSkills(refresh),
      subscribeRehearsalCases(refresh),
      subscribeReplyTelemetryVisibility(refresh),
      subscribeReadAloudRate(refresh),
      subscribeChatUxPreferences(refresh),
      subscribeCodeWrapPreference(refresh),
      subscribeSendShortcutPreference(refresh),
      subscribeCommandPalettePins(refresh),
      subscribeSidebarStreamPreferences(refresh),
      subscribeRememberedAgentModelReasoningEfforts(refresh),
      subscribeArtifactLastViewed(refresh),
      subscribeHtmlViewportPreferences(refresh),
    ];
    refresh();
    return () => {
      for (const stop of stops) stop();
    };
  }, [actors]);

  function clearPreferences() {
    setRequestedFor(null);
    try {
      for (const preference of browserPreferences) preference.clear(actors);
    } catch {
      setStored(holdsAnything(actors));
      setResult("failed");
      return;
    }
    setStored(holdsAnything(actors));
    // Storage that silently refused the removals still holds something.
    setResult(holdsAnything(actors) ? "failed" : "cleared");
  }

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-2xl border border-border/70 bg-card p-6 shadow-outline"
    >
      <div className="flex min-h-7 items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-app-ink" id={headingId}>
          {t(m.thisBrowser)}
        </h2>
        {confirming ? null : (
          <Button
            disabled={!stored}
            onClick={() => {
              setResult(undefined);
              setRequestedFor(actors);
            }}
            size="compact"
            tone="secondary"
          >
            {t(m.clear)}
          </Button>
        )}
      </div>
      <p className="mt-3 text-sm text-muted-foreground">
        {t(m.thisBrowserHint)}
      </p>
      <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
        {browserPreferences.map((preference) => {
          const message = browserPreferenceLabels[preference.module];
          return (
            <li key={preference.label}>
              {message ? t(message) : preference.label}
            </li>
          );
        })}
      </ul>
      {confirming ? (
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <p className="mr-auto text-sm text-foreground">
            {t(m.clearPreferencesConfirm)}
          </p>
          <Button
            onClick={() => setRequestedFor(null)}
            size="compact"
            tone="ghost"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            onClick={clearPreferences}
            size="compact"
            tone="danger"
          >
            {t(m.clearPreferences)}
          </Button>
        </div>
      ) : null}
      {result === "cleared" ? (
        <p className="mt-3 text-xs text-muted-foreground" role="status">
          {t(m.preferencesCleared)}
        </p>
      ) : null}
      {result === "failed" ? (
        <p
          className="mt-3 text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          {t(m.preferencesClearFailed)}
        </p>
      ) : null}
    </section>
  );
}

function holdsAnything(actors: BrowserActors) {
  return browserPreferences.some((preference) =>
    preference.hasAnything(actors),
  );
}
