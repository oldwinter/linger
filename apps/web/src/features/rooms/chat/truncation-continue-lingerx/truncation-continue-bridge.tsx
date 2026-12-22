import { useEffect } from "react";

import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRoomMember,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";

import type { MessageComposition } from "../message-composer";
import { useRoomLiveTruncatedMessageIds } from "../reply-telemetry-lingerx/reply-telemetry-store";
import type { projectDirectPeerState } from "../room-composer-dock";
import {
  clearRoomTruncationContinueContext,
  syncRoomTruncationContinueContext,
  type TruncationPendingMessageLike,
} from "./truncation-continue-store";

export interface TruncationContinueRoomBridgeProps {
  readonly room: TeamHubRoom;
  readonly messages: readonly TeamHubMessage[];
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly pendingMessages: readonly TruncationPendingMessageLike[];
  readonly directPeerState: ReturnType<typeof projectDirectPeerState>;
  readonly members: readonly TeamHubRoomMember[];
  readonly mentionOptions: readonly TeamHubActorRef[];
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly sendMessage: (value: MessageComposition) => Promise<void>;
}

/**
 * Zero-DOM Room synchronizer mounted alongside ReplyTelemetryPersistedBaselineSync.
 * Keeps Room-level continuation eligibility, disable state, and existing send
 * pipeline access available to truncated Assistant replies without adding props
 * to memoized `MessageRow` instances (preserving 0 extra re-renders on 200+ rows).
 */
export function TruncationContinueRoomBridge({
  actorDisplayNames,
  directPeerState,
  members,
  mentionOptions,
  messages,
  pendingMessages,
  room,
  runStatuses,
  sendMessage,
}: TruncationContinueRoomBridgeProps) {
  const liveTruncatedMessageIdsKey = useRoomLiveTruncatedMessageIds(room.id);

  useEffect(() => {
    syncRoomTruncationContinueContext({
      actorDisplayNames,
      directPeerState,
      liveTruncatedMessageIdsKey,
      members,
      mentionOptions,
      messages,
      pendingMessages,
      room,
      runStatuses,
      sendMessage,
    });
  }, [
    actorDisplayNames,
    directPeerState,
    liveTruncatedMessageIdsKey,
    members,
    mentionOptions,
    messages,
    pendingMessages,
    room,
    runStatuses,
    sendMessage,
  ]);

  useEffect(
    () => () => {
      clearRoomTruncationContinueContext(room.id);
    },
    [room.id],
  );

  return null;
}
