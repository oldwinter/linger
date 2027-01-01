import { findEveryoneMentionMatches } from "@/features/teamhub/everyone-mention";
import {
  documentReferenceKey,
  findTeamHubMessageTokenMatches,
  teamHubActorMentionTokens,
  type TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import type { RoomComposerDocumentReference } from "../room-drafts";
import {
  composerSkillHighlights,
  type MessageDocumentOption,
  type MessageSkillOption,
} from "./message-composer-references";
function findDocumentOption(
  reference: RoomComposerDocumentReference,
  documentOptions: MessageDocumentOption[],
) {
  return documentOptions.find(
    (option) => option.documentId === reference.documentId,
  );
}

type ComposerReferenceMatch = { start: number; end: number; token: string } & (
  | { kind: "everyone" }
  | { kind: "actor"; actor: TeamHubActorRef }
  | { kind: "document"; document: MessageDocumentOption }
  | { kind: "skill"; skill: MessageSkillOption }
);

export function findComposerReferenceMatches(
  body: string,
  mentions: TeamHubActorRef[],
  mentionTokens: Readonly<Record<string, string>> | undefined,
  documentReferences: RoomComposerDocumentReference[],
  documentOptions: MessageDocumentOption[],
  skillReferences: TeamHubMessageSkillReference[],
  skillOptions: MessageSkillOption[],
  directAgent?: TeamHubActorRef,
  everyoneMentionEnabled = false,
) {
  const hasLocalSkillOptions = skillOptions.some(
    (option) => option.structured === false,
  );
  const everyoneMatches = everyoneMentionEnabled
    ? findEveryoneMentionMatches(body)
    : [];
  if (
    mentions.length === 0 &&
    documentReferences.length === 0 &&
    skillReferences.length === 0 &&
    !(directAgent?.kind === "agent" && hasLocalSkillOptions) &&
    everyoneMatches.length === 0
  ) {
    return [];
  }
  const actorsByToken = new Map(
    mentions.flatMap((actor) =>
      teamHubActorMentionTokens(actor, mentionTokens).map(
        (token) => [token, actor] as const,
      ),
    ),
  );
  const documentsByOccurrence = new Map<string, MessageDocumentOption>();
  for (const reference of documentReferences) {
    const document = findDocumentOption(reference, documentOptions);
    if (document)
      documentsByOccurrence.set(documentReferenceKey(reference), document);
  }
  const { skillsByTargetAndToken, localSkillTokens } = composerSkillHighlights(
    skillReferences,
    skillOptions,
  );
  const matches: ComposerReferenceMatch[] = [];
  let activeAgentId: string | null =
    directAgent?.kind === "agent" ? directAgent.id : null;
  const tokens = new Set([
    ...actorsByToken.keys(),
    ...documentReferences.map((ref) => ref.token),
    ...skillReferences.map((reference) => reference.token),
    ...localSkillTokens,
  ]);
  for (const match of findTeamHubMessageTokenMatches(body, tokens)) {
    const position = {
      start: match.index,
      end: match.index + match.token.length,
      token: match.token,
    };
    const actor = actorsByToken.get(match.token);
    if (actor) {
      activeAgentId = actor.kind === "agent" ? actor.id : null;
      matches.push({ ...position, kind: "actor", actor });
      continue;
    }
    const skill = activeAgentId
      ? skillsByTargetAndToken.get(`${activeAgentId}\u0000${match.token}`)
      : undefined;
    if (skill) {
      matches.push({ ...position, kind: "skill", skill });
      continue;
    }
    const document = documentsByOccurrence.get(documentReferenceKey(match));
    if (document) {
      matches.push({ ...position, kind: "document", document });
    }
  }
  if (everyoneMatches.length > 0) {
    for (const everyoneMatch of everyoneMatches) {
      const overlaps = matches.some(
        (existing) =>
          everyoneMatch.start < existing.end &&
          everyoneMatch.end > existing.start,
      );
      if (!overlaps) {
        matches.push({ ...everyoneMatch, kind: "everyone" });
      }
    }
    matches.sort((first, second) => first.start - second.start);
  }
  return matches;
}
