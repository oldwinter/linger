import { replaceEqualDeep } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import {
  presentTeamHubMessageAttachments,
  type TeamHubMessagePresentation,
} from "@/features/teamhub/teamhub-runtime";
import { referencedMessageActors } from "@/features/teamhub/teamhub-message-content";
import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";

type RoomMessagePresentations = Record<string, TeamHubMessagePresentation>;

interface RoomMessagePresentationInput {
  deliveryPresentations: Readonly<RoomMessagePresentations>;
  mentionOptions: TeamHubActorRef[];
  messages: TeamHubMessage[];
  roomMessagePresentations: Readonly<RoomMessagePresentations>;
}

/**
 * Resolves presentations and keeps every entry whose content did not change
 * from the previous result, so memoized rows skip unrelated Messages.
 */
export function useRoomMessagePresentations({
  deliveryPresentations,
  mentionOptions,
  messages,
  roomMessagePresentations,
}: RoomMessagePresentationInput) {
  const resolved = useMemo(
    () =>
      resolveRoomMessagePresentations({
        deliveryPresentations,
        mentionOptions,
        messages,
        roomMessagePresentations,
      }),
    [deliveryPresentations, mentionOptions, messages, roomMessagePresentations],
  );
  const [previous, setPrevious] = useState<RoomMessagePresentations>(resolved);
  const presentations = useMemo(
    () => replaceEqualDeep(previous, resolved),
    [previous, resolved],
  );
  if (presentations !== previous) {
    setPrevious(presentations);
  }
  return presentations;
}

export function resolveRoomMessagePresentations({
  deliveryPresentations,
  mentionOptions,
  messages,
  roomMessagePresentations,
}: RoomMessagePresentationInput): RoomMessagePresentations {
  const presentations = {
    ...deliveryPresentations,
    ...roomMessagePresentations,
  };

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message) continue;
    const deliveryPresentation = deliveryPresentations?.[message.id];
    const roomPresentation = roomMessagePresentations?.[message.id];
    const roomMentions = Array.isArray(roomPresentation?.mentions)
      ? roomPresentation.mentions.every(Boolean)
        ? roomPresentation.mentions
        : roomPresentation.mentions.filter(Boolean)
      : [];
    const deliveryMentions = Array.isArray(deliveryPresentation?.mentions)
      ? deliveryPresentation.mentions.every(Boolean)
        ? deliveryPresentation.mentions
        : deliveryPresentation.mentions.filter(Boolean)
      : [];
    const mentions = roomMentions.length
      ? roomMentions
      : deliveryMentions.length
        ? deliveryMentions
        : referencedMessageActors(message.segments, mentionOptions);
    const messageAttachments = Array.isArray(message.attachments)
      ? presentTeamHubMessageAttachments(
          message.attachments.every(Boolean)
            ? message
            : { ...message, attachments: message.attachments.filter(Boolean) },
        )
      : [];
    presentations[message.id] = {
      attachments: firstPresentedAttachments(
        roomPresentation?.attachments,
        deliveryPresentation?.attachments,
        messageAttachments,
      ),
      mentions,
    };
  }

  return presentations;
}

export function mergePresentationActors(
  ...groups: ReadonlyArray<readonly TeamHubActorRef[] | null | undefined>
): TeamHubActorRef[] {
  const seen = new Set<string>();
  const actors: TeamHubActorRef[] = [];
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const actor of group) {
      if (!actor || seen.has(actor.id)) continue;
      seen.add(actor.id);
      actors.push(actor);
    }
  }
  return actors;
}

function firstPresentedAttachments(
  ...candidates: Array<
    TeamHubMessagePresentation["attachments"] | null | undefined
  >
): TeamHubMessagePresentation["attachments"] {
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length) return candidate;
  }
  return [];
}
