import type {
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { safeDecodeURIComponent } from "@/lib/safe-decode-uri-component";

import type { TenantRunningTask } from "../../use-room-activity";

export interface PopoverSuggestionTarget {
  readonly agentActorId: string;
  readonly agentName: string;
  readonly canManage: boolean;
  readonly id: string;
  readonly kind: "suggestion";
  readonly summary?: string;
  readonly title: string;
}

export type ActivityPopoverTarget =
  | {
      readonly fallbackItem?: TeamHubWorkItem;
      readonly kind: "work_item";
      readonly workItemId: string;
    }
  | {
      readonly decisionId: string;
      readonly kind: "decision";
    }
  | {
      readonly kind: "running_task";
      readonly task: TenantRunningTask;
    }
  | {
      readonly kind: "active_room";
      readonly roomId: string;
      readonly threadId?: string;
    }
  | {
      readonly kind: "attention_room";
      readonly roomId: string;
      readonly threadId?: string;
    }
  | {
      readonly kind: "routine";
      readonly roomId: string;
      readonly routine?: TeamHubRoutine;
      readonly routineId: string;
    }
  | PopoverSuggestionTarget
  | {
      readonly item?: TeamHubNeedsYouTrackingItem;
      readonly kind: "tracking";
      readonly trackingItemId: string;
    };

export function activityPopoverTargetKey(
  target: ActivityPopoverTarget,
): string {
  switch (target.kind) {
    case "work_item":
      return `work_item:${target.workItemId}`;
    case "decision":
      return `decision:${target.decisionId}`;
    case "running_task":
      return `running_task:${target.task.task_id}`;
    case "active_room":
      return `active_room:${target.threadId ?? target.roomId}`;
    case "attention_room":
      return `attention_room:${target.threadId ?? target.roomId}`;
    case "routine":
      return `routine:${target.routineId}`;
    case "suggestion":
      return `suggestion:${target.agentActorId}:${target.id}`;
    case "tracking":
      return `tracking:${target.trackingItemId}`;
  }
}

export function isExplicitJumpClick(event: {
  button?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
}): boolean {
  return Boolean(event.metaKey || event.ctrlKey || event.button === 1);
}

export type TrackingRoomTarget =
  | {
      readonly kind: "resolved";
      readonly messageId?: string;
      readonly roomId: string;
      readonly threadRootId?: string;
    }
  | {
      readonly kind: "unresolved_thread";
      readonly messageId?: string;
      readonly parentRoomId: string;
      readonly threadRootId: string;
    };

function resolveRoomWithOptionalThread({
  messageId,
  roomId,
  roomsById,
  threadParam,
}: {
  readonly messageId?: string;
  readonly roomId: string;
  readonly roomsById?: ReadonlyMap<string, TeamHubRoomListItem>;
  readonly threadParam?: string;
}): TrackingRoomTarget {
  const decodedMessageId = messageId
    ? safeDecodeURIComponent(messageId)
    : undefined;
  const decodedThread = threadParam?.trim()
    ? safeDecodeURIComponent(threadParam.trim())
    : undefined;

  if (!decodedThread) {
    return {
      kind: "resolved",
      messageId: decodedMessageId,
      roomId,
    };
  }

  // Strictly resolve the unique thread Room matching `?thread=<rootOrThreadId>`.
  // Never guess or fall back to the parent Room when a thread cannot be uniquely
  // located, so quick replies cannot be misrouted into the parent conversation.
  const matches: TeamHubRoomListItem[] = [];
  if (roomsById) {
    for (const candidate of roomsById.values()) {
      if (candidate.kind !== "thread") continue;
      const matchesRoot =
        candidate.parent_room_id === roomId &&
        candidate.root_message_id === decodedThread;
      const matchesThreadRoomId =
        candidate.id === decodedThread &&
        (!candidate.parent_room_id || candidate.parent_room_id === roomId);
      if (matchesRoot || matchesThreadRoomId) {
        matches.push(candidate);
      }
    }
  }

  if (matches.length === 1 && matches[0]) {
    return {
      kind: "resolved",
      messageId: decodedMessageId,
      roomId: matches[0].id,
      threadRootId: matches[0].root_message_id ?? decodedThread,
    };
  }

  return {
    kind: "unresolved_thread",
    messageId: decodedMessageId,
    parentRoomId: roomId,
    threadRootId: decodedThread,
  };
}

/**
 * Extracts a Room (or uniquely resolved Thread Room) target when a due
 * follow-up item originates from a chat conversation. Preserves `?thread=...`
 * semantics and refuses to fall back to a parent Room when the thread target
 * cannot be uniquely resolved.
 */
export function resolveTrackingRoomTarget(
  sourceRef: string | undefined,
  roomsById?: ReadonlyMap<string, TeamHubRoomListItem>,
): TrackingRoomTarget | null {
  const raw = sourceRef?.trim();
  if (!raw) return null;

  const teamHubRoomMatch =
    /^teamhub:\/\/rooms?\/([^/?#]+)(?:\/(?:messages?|msg)\/([^/?#]+)|\/(?:messages?|chat))?(?:\?([^#]*))?(?:#(.*))?$/i.exec(
      raw,
    );
  if (teamHubRoomMatch?.[1]) {
    const roomId = safeDecodeURIComponent(teamHubRoomMatch[1]);
    const query = teamHubRoomMatch[3]
      ? new URLSearchParams(teamHubRoomMatch[3])
      : null;
    const messageId =
      teamHubRoomMatch[2] ||
      query?.get("message") ||
      query?.get("msg") ||
      query?.get("m") ||
      undefined;
    const threadParam = query?.get("thread") ?? undefined;
    return resolveRoomWithOptionalThread({
      messageId,
      roomId,
      roomsById,
      threadParam,
    });
  }

  const shortRoomMatch =
    /^room:([^/?#:]+)(?:(?:\/(?:messages?|msg)\/|:messages?:|:msg:|#)([^/?#&]+))?(?:\?([^#]*))?$/i.exec(
      raw,
    );
  if (shortRoomMatch?.[1]) {
    const roomId = safeDecodeURIComponent(shortRoomMatch[1]);
    const query = shortRoomMatch[3]
      ? new URLSearchParams(shortRoomMatch[3])
      : null;
    const messageId =
      shortRoomMatch[2] ||
      query?.get("message") ||
      query?.get("msg") ||
      query?.get("m") ||
      undefined;
    const threadParam = query?.get("thread") ?? undefined;
    return resolveRoomWithOptionalThread({
      messageId,
      roomId,
      roomsById,
      threadParam,
    });
  }

  const internalRoomPathMatch =
    /^\/t\/[^/?#]+\/rooms\/([^/?#]+)(?:\/chat)?(?:\?([^#]*))?(?:#(.*))?$/i.exec(
      raw,
    );
  if (internalRoomPathMatch?.[1]) {
    const roomId = safeDecodeURIComponent(internalRoomPathMatch[1]);
    const query = internalRoomPathMatch[2]
      ? new URLSearchParams(internalRoomPathMatch[2])
      : null;
    const messageId =
      query?.get("message") ||
      query?.get("msg") ||
      query?.get("m") ||
      undefined;
    const threadParam = query?.get("thread") ?? undefined;
    return resolveRoomWithOptionalThread({
      messageId,
      roomId,
      roomsById,
      threadParam,
    });
  }

  const slashMatch = /^([^/?#]+)\/([^/?#]+)$/.exec(raw);
  if (slashMatch?.[1] && slashMatch[2]) {
    const first = safeDecodeURIComponent(slashMatch[1]);
    const second = safeDecodeURIComponent(slashMatch[2]);
    if (
      roomsById?.has(first) ||
      (/^room[_-]/i.test(first) && /^(?:msg|message)[_-]/i.test(second))
    ) {
      return { kind: "resolved", messageId: second, roomId: first };
    }
  }

  return null;
}
