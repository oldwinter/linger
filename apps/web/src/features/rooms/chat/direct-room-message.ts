import { formatTeamHubMentionToken } from "@/features/teamhub/teamhub-message-content";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";

import type { MessageComposition } from "./message-composer";

export function composeDirectRoomMessage(
  composition: MessageComposition,
  peer: TeamHubActorRef,
): MessageComposition {
  const token =
    composition.mentionTokens?.[peer.id] ?? formatTeamHubMentionToken(peer);
  return {
    ...composition,
    body: composition.body ? `${token} ${composition.body}` : token,
    mentions: [
      peer,
      ...composition.mentions.filter((mention) => mention.id !== peer.id),
    ],
  };
}

/** Sends with the peer's @ while the composer keeps the unprefixed body. */
export function withDirectRoomWireBody<T extends MessageComposition>(
  composition: T,
  peer?: TeamHubActorRef,
): T & { wireBody: string } {
  const wire = peer ? composeDirectRoomMessage(composition, peer) : composition;
  return { ...composition, mentions: wire.mentions, wireBody: wire.body };
}

export function presentDirectRoomMessage(
  message: TeamHubMessage,
  peer?: TeamHubActorRef,
): TeamHubMessage {
  if (!Array.isArray(message.segments)) {
    return message;
  }
  const safeSegments = message.segments.filter(
    (segment): segment is TeamHubMessageSegment =>
      Boolean(segment) && typeof segment === "object",
  );
  const sanitizedMessage =
    safeSegments.length === message.segments.length
      ? message
      : { ...message, segments: safeSegments };
  if (
    !peer ||
    sanitizedMessage.author?.kind !== "human" ||
    safeSegments.length === 0
  ) {
    return sanitizedMessage;
  }
  const [mention, ...rest] = safeSegments;
  if (
    mention?.type !== "reference" ||
    mention.target !== peer.id ||
    mention.target_type !== "agent"
  ) {
    return sanitizedMessage;
  }
  const segments = dropLeadingWhitespace(rest);
  const raw_message = segments
    .map((segment) =>
      typeof segment?.content === "string" ? segment.content : "",
    )
    .join("");
  if (!segments.length || !raw_message) {
    return sanitizedMessage;
  }
  return { ...sanitizedMessage, raw_message, segments };
}

/**
 * Presents each Message object once for one peer, so an unchanged Message keeps
 * its presented identity (and its memoized row) when other Messages arrive.
 */
export function createDirectRoomMessagePresenter(peer?: TeamHubActorRef) {
  const presented = new WeakMap<TeamHubMessage, TeamHubMessage>();
  return (message: TeamHubMessage) => {
    let result = presented.get(message);
    if (!result) {
      result = presentDirectRoomMessage(message, peer);
      presented.set(message, result);
    }
    return result;
  };
}

function dropLeadingWhitespace(
  segments: TeamHubMessageSegment[],
): TeamHubMessageSegment[] {
  const first = segments[0];
  if (!first || typeof first !== "object") {
    return segments;
  }
  if (first.type !== "text" || typeof first.content !== "string") {
    return segments;
  }
  const content = first.content.replace(/^\s+/, "");
  if (!content) {
    return dropLeadingWhitespace(segments.slice(1));
  }
  return [{ ...first, content }, ...segments.slice(1)];
}
