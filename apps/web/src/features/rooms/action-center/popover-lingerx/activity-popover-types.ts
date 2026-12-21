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

export interface TrackingRoomTarget {
  readonly messageId?: string;
  readonly roomId: string;
}

/**
 * Extracts a Room target when a due follow-up item originates from a chat
 * conversation so the popover can render surrounding context and quick replies.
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
    return {
      messageId: messageId ? safeDecodeURIComponent(messageId) : undefined,
      roomId,
    };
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
      undefined;
    return {
      messageId: messageId ? safeDecodeURIComponent(messageId) : undefined,
      roomId,
    };
  }

  const slashMatch = /^([^/?#]+)\/([^/?#]+)$/.exec(raw);
  if (slashMatch?.[1] && slashMatch[2]) {
    const first = safeDecodeURIComponent(slashMatch[1]);
    const second = safeDecodeURIComponent(slashMatch[2]);
    if (
      roomsById?.has(first) ||
      (/^room[_-]/i.test(first) && /^(?:msg|message)[_-]/i.test(second))
    ) {
      return { messageId: second, roomId: first };
    }
  }

  return null;
}
