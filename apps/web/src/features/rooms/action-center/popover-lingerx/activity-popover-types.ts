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

/**
 * Sanitizes technical error strings in Simple Mode so non-technical users never
 * see raw HTTP details, stack errors, or run IDs.
 */
export function formatPopoverError(
  error: unknown,
  fallback: string,
  isSimpleMode: boolean,
): string {
  if (isSimpleMode) return fallback;
  return error instanceof Error && error.message ? error.message : fallback;
}

export type StrictThreadParam =
  | { readonly kind: "none" }
  | { readonly kind: "valid"; readonly threadId: string }
  | { readonly kind: "invalid" };

/**
 * Validates every `thread` query parameter using `getAll("thread")`.
 * Rejects any empty/blank value or conflicting multiple values so malformed
 * links like `?thread=&thread=root` or `?thread=a&thread=b` can never silently
 * degrade into a parent-room target.
 */
export function parseStrictThreadParam(
  query: URLSearchParams | null,
): StrictThreadParam {
  if (!query) return { kind: "none" };
  const rawValues = query.getAll("thread");
  if (rawValues.length === 0) return { kind: "none" };
  if (rawValues.length > 1) return { kind: "invalid" };

  const trimmed = (rawValues[0] ?? "").trim();
  if (!trimmed) return { kind: "invalid" };
  const decoded = safeDecodeURIComponent(trimmed).trim();
  if (!decoded) return { kind: "invalid" };
  return { kind: "valid", threadId: decoded };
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
    }
  | {
      readonly kind: "invalid_target";
      readonly reason: "cross_tenant" | "malformed_thread";
    };

function resolveRoomWithStrictThread({
  messageId,
  roomId,
  roomsById,
  query,
}: {
  readonly messageId?: string;
  readonly query: URLSearchParams | null;
  readonly roomId: string;
  readonly roomsById?: ReadonlyMap<string, TeamHubRoomListItem>;
}): TrackingRoomTarget {
  const decodedMessageId = messageId
    ? safeDecodeURIComponent(messageId)
    : undefined;
  const threadParam = parseStrictThreadParam(query);

  if (threadParam.kind === "invalid") {
    return { kind: "invalid_target", reason: "malformed_thread" };
  }

  if (threadParam.kind === "none") {
    return {
      kind: "resolved",
      messageId: decodedMessageId,
      roomId,
    };
  }

  const decodedThread = threadParam.threadId;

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
      // Strictly preserve true root_message_id; never masquerade a thread Room
      // ID as a root message ID if `root_message_id` is absent.
      threadRootId: matches[0].root_message_id || undefined,
    };
  }

  return {
    kind: "unresolved_thread",
    messageId: decodedMessageId,
    parentRoomId: roomId,
    threadRootId: decodedThread,
  };
}

function readTrackingMessageParam(
  query: URLSearchParams | null,
): string | undefined {
  return (
    query?.get("message") || query?.get("msg") || query?.get("m") || undefined
  );
}

/**
 * Extracts a Room (or uniquely resolved Thread Room) target when a due
 * follow-up item originates from a chat conversation. Strictly enforces
 * `getAll("thread")` validation and same-tenant verification, refusing to fall
 * back to a parent Room on malformed, conflicting, unresolved, or cross-tenant
 * links.
 */
export function resolveTrackingRoomTarget(
  sourceRef: string | undefined,
  roomsById?: ReadonlyMap<string, TeamHubRoomListItem>,
  currentTenantId?: string,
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
    const messageId = teamHubRoomMatch[2] || readTrackingMessageParam(query);
    return resolveRoomWithStrictThread({
      messageId,
      query,
      roomId,
      roomsById,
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
    const messageId = shortRoomMatch[2] || readTrackingMessageParam(query);
    return resolveRoomWithStrictThread({
      messageId,
      query,
      roomId,
      roomsById,
    });
  }

  const internalRoomPathMatch =
    /^\/t\/([^/?#]+)\/rooms\/([^/?#]+)(?:\/(?:chat|messages?\/([^/?#]+)))?(?:\?([^#]*))?(?:#(.*))?$/i.exec(
      raw,
    );
  if (internalRoomPathMatch?.[1] && internalRoomPathMatch[2]) {
    const pathTenant = safeDecodeURIComponent(internalRoomPathMatch[1]);
    if (!currentTenantId || pathTenant !== currentTenantId) {
      return { kind: "invalid_target", reason: "cross_tenant" };
    }
    const roomId = safeDecodeURIComponent(internalRoomPathMatch[2]);
    const query = internalRoomPathMatch[4]
      ? new URLSearchParams(internalRoomPathMatch[4])
      : null;
    const messageId =
      internalRoomPathMatch[3] || readTrackingMessageParam(query);
    return resolveRoomWithStrictThread({
      messageId,
      query,
      roomId,
      roomsById,
    });
  }

  const relativeRoomPathMatch =
    /^\/rooms\/([^/?#]+)(?:\/(?:chat|messages?\/([^/?#]+)))?(?:\?([^#]*))?(?:#(.*))?$/i.exec(
      raw,
    );
  if (relativeRoomPathMatch?.[1]) {
    const roomId = safeDecodeURIComponent(relativeRoomPathMatch[1]);
    const query = relativeRoomPathMatch[3]
      ? new URLSearchParams(relativeRoomPathMatch[3])
      : null;
    const messageId =
      relativeRoomPathMatch[2] || readTrackingMessageParam(query);
    return resolveRoomWithStrictThread({
      messageId,
      query,
      roomId,
      roomsById,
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
