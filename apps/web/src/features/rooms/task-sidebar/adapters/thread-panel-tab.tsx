import { useState } from "react";
import { useLocation, useSearchParams } from "react-router";

import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";

import { ThreadPanel } from "../../chat/thread-panel";
import { readSourceJumpNonce } from "../../source-jump";

export function ThreadPanelTab({
  accountId,
  activityRoomId,
  anchorMessage,
  hidden = false,
  mentionOptions,
  onOpenProfile,
  rootMentions,
  tenantId,
}: {
  accountId: string;
  activityRoomId?: string;
  anchorMessage: TeamHubMessage;
  hidden?: boolean;
  mentionOptions: TeamHubActorRef[];
  onOpenProfile?: (actorId: string) => void;
  rootMentions?: TeamHubActorRef[];
  tenantId: string;
}) {
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [threadRoomId, setThreadRoomId] = useState(
    anchorMessage.thread?.room_id,
  );
  const activeThreadLink = searchParams.get("thread") === anchorMessage.id;
  const linkedMessageId = activeThreadLink
    ? searchParams.get("message") || null
    : null;
  const linkedMessageHighlight = activeThreadLink
    ? searchParams.get("highlight") || null
    : null;
  const linkedJumpNonce = activeThreadLink
    ? readSourceJumpNonce(location.state)
    : null;
  // Activity observes this conversation's Run Status Query, including while its tab
  // is hidden. Keep only that source mounted so its existing SSE stays alive.
  const keepMounted = Boolean(
    activityRoomId && activityRoomId === threadRoomId,
  );
  return (
    <div
      className={
        hidden
          ? "hidden"
          : "flex h-full min-h-0 flex-col overflow-hidden app-work-surface"
      }
      data-testid={`panel-tab-thread-${anchorMessage.id}`}
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      {hidden && !keepMounted ? null : (
        <ThreadPanel
          accountId={accountId}
          hidden={hidden}
          linkedJumpNonce={linkedJumpNonce}
          linkedMessageHighlight={linkedMessageHighlight}
          linkedMessageId={linkedMessageId}
          mentionOptions={mentionOptions}
          onOpenProfile={onOpenProfile}
          onRoomResolved={setThreadRoomId}
          rootMentions={rootMentions}
          rootMessage={anchorMessage}
          tenantId={tenantId}
        />
      )}
    </div>
  );
}
