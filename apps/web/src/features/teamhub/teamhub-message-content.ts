import { startsMentionToken } from "./mention-boundary";
import type { TeamHubActorRef, TeamHubMessageSegment } from "./teamhub-types";
import { isRecord } from "@linger/service-kit";

const messageIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A delivered Document shown as a card; a canvas is a card that also opens in the panel. */
export function isDocumentCardSegment(
  segment: TeamHubMessageSegment | null | undefined,
) {
  return (
    segment?.type === "document" &&
    (segment.presentation === "card" || segment.presentation === "canvas")
  );
}
const maximumMessageLength = 50_000;
const maximumMessageSegments = 1_000;

export interface TeamHubMessageFileReference {
  documentId: string;
  documentVersionId: string;
  filename: string;
}

export interface TeamHubMessageDocumentReference {
  documentId: string;
  /** Zero-based among boundary-valid matches. Older drafts select the first. */
  occurrence?: number;
  token: string;
}

export interface TeamHubMessageSkillReference {
  manifestVersion: string;
  skillId: string;
  target: string;
  token: string;
}

export interface TeamHubStructuredMessageContent {
  raw_message: string;
  segments: TeamHubMessageSegment[];
}

export function createTeamHubMessageContent({
  files,
  mentions,
  mentionTokens,
  documentReferences = [],
  skillReferences = [],
  text,
}: {
  files: TeamHubMessageFileReference[];
  mentions: TeamHubActorRef[];
  mentionTokens?: Readonly<Record<string, string>>;
  documentReferences?: TeamHubMessageDocumentReference[];
  skillReferences?: TeamHubMessageSkillReference[];
  text: string;
}): TeamHubStructuredMessageContent {
  const safeFiles = Array.isArray(files) ? files.filter(Boolean) : [];
  const safeMentions = Array.isArray(mentions) ? mentions.filter(Boolean) : [];
  const safeDocumentReferences = Array.isArray(documentReferences)
    ? documentReferences.filter(Boolean)
    : [];
  const safeSkillReferences = Array.isArray(skillReferences)
    ? skillReferences.filter(Boolean)
    : [];
  const safeText = typeof text === "string" ? text : "";
  const segments = textSegments(
    safeText,
    safeMentions,
    safeDocumentReferences,
    safeSkillReferences,
    mentionTokens,
  );

  for (const file of safeFiles) {
    if (segments.length) {
      segments.push({ content: "\n", type: "text" });
    }
    segments.push({
      content: file.filename,
      document_id: file.documentId,
      presentation: "card",
      type: "document",
    });
  }

  const rawMessage = segments.map((segment) => segment.content).join("");
  if (!isTeamHubMessageContent(rawMessage, segments)) {
    throw new Error("TeamHub Message content is invalid.");
  }
  return { raw_message: rawMessage, segments };
}

export function isTeamHubMessageContent(
  rawMessage: unknown,
  segments: unknown,
): segments is TeamHubMessageSegment[] {
  if (
    typeof rawMessage !== "string" ||
    rawMessage.length === 0 ||
    rawMessage.length > maximumMessageLength ||
    !Array.isArray(segments) ||
    segments.length === 0 ||
    segments.length > maximumMessageSegments
  ) {
    return false;
  }

  let reconstructed = "";
  for (const segment of segments) {
    if (!isTeamHubMessageSegment(segment)) {
      return false;
    }
    reconstructed += segment.content;
    if (reconstructed.length > maximumMessageLength) {
      return false;
    }
  }
  return reconstructed === rawMessage;
}

export function referencedMessageActors(
  segments: readonly TeamHubMessageSegment[] | null | undefined,
  actors: readonly TeamHubActorRef[] | null | undefined,
): TeamHubActorRef[] {
  if (!Array.isArray(segments) || !Array.isArray(actors)) {
    return [];
  }
  const actorsById = new Map<string, TeamHubActorRef>();
  for (const actor of actors) {
    if (actor && typeof actor.id === "string") {
      actorsById.set(actor.id, actor);
    }
  }
  if (actorsById.size === 0) {
    return [];
  }
  const referenced: TeamHubActorRef[] = [];
  const seen = new Set<string>();

  for (const segment of segments) {
    if (
      !segment ||
      segment.type !== "reference" ||
      typeof segment.target !== "string" ||
      seen.has(segment.target)
    ) {
      continue;
    }
    const actor = actorsById.get(segment.target);
    const expectedTargetType = actor?.kind === "human" ? "user" : "agent";
    if (actor && segment.target_type === expectedTargetType) {
      referenced.push(actor);
      seen.add(actor.id);
    }
  }
  return referenced;
}

export function formatTeamHubMentionToken(actor: TeamHubActorRef) {
  const displayName =
    typeof actor?.display_name === "string" ? actor.display_name : "";
  const name = displayName.trim().replace(/^@+/, "");
  return `@${name.replace(/\s+/g, " ")}`;
}

export function teamHubMentionTokenAliases(actor: TeamHubActorRef) {
  const token = formatTeamHubMentionToken(actor);
  const legacyToken = token.replace(/\s+/g, "_");
  return token === legacyToken ? [token] : [token, legacyToken];
}

export function teamHubActorMentionTokens(
  actor: TeamHubActorRef,
  mentionTokens?: Readonly<Record<string, string>>,
): string[] {
  const customToken = mentionTokens?.[actor.id]?.trim();
  if (customToken) {
    return [customToken];
  }
  return teamHubMentionTokenAliases(actor);
}

export function findTeamHubMessageTokenMatches(
  text: string,
  tokens: Iterable<string> | null | undefined,
) {
  if (
    typeof text !== "string" ||
    !text ||
    !tokens ||
    typeof tokens[Symbol.iterator] !== "function"
  ) {
    return [];
  }
  const candidates = [...new Set(tokens)]
    .filter(
      (token): token is string => typeof token === "string" && token.length > 0,
    )
    .sort((left, right) => right.length - left.length);
  if (candidates.length === 0) {
    return [];
  }
  // A token starts at the beginning, after punctuation, or after a character of
  // an unspaced script; the same predicate answers for the picker, so the two
  // cannot drift apart. A word ending in a combining mark counts as that word.
  const matcher = new RegExp(
    candidates.map(tokenBoundaryPattern).join("|"),
    "gu",
  );
  const counts = new Map<string, number>();
  return [...text.matchAll(matcher)]
    .filter((match) => startsMentionToken(text, match.index))
    .map((match) => {
      const token = match[0];
      const occurrence = counts.get(token) ?? 0;
      counts.set(token, occurrence + 1);
      return {
        index: match.index,
        token,
        ...(occurrence ? { occurrence } : {}),
      };
    });
}

export function documentReferenceKey({
  token,
  occurrence = 0,
}: {
  token: string;
  occurrence?: number;
}) {
  return `${occurrence}\0${token}`;
}

function textSegments(
  text: string,
  mentions: TeamHubActorRef[],
  documentReferences: TeamHubMessageDocumentReference[],
  skillReferences: TeamHubMessageSkillReference[],
  mentionTokens?: Readonly<Record<string, string>>,
) {
  const segmentsByToken = new Map<string, TeamHubMessageSegment>();
  const skillSegmentsByToken = new Map<string, TeamHubMessageSegment[]>();
  for (const actor of mentions) {
    for (const token of teamHubActorMentionTokens(actor, mentionTokens)) {
      const existing = segmentsByToken.get(token);
      if (
        existing?.type === "reference" &&
        (existing.target !== actor.id ||
          existing.target_type !== (actor.kind === "human" ? "user" : "agent"))
      ) {
        throw new Error(`Mention token ${token} matches more than one Actor.`);
      }
      registerToken(segmentsByToken, token, {
        content: token,
        target: actor.id,
        target_type: actor.kind === "human" ? "user" : "agent",
        type: "reference",
      });
    }
  }
  const documentsByOccurrence = new Map<string, TeamHubMessageSegment>();
  for (const document of documentReferences) {
    if (segmentsByToken.has(document.token)) {
      throw new Error(
        `Message token ${document.token} matches more than one reference.`,
      );
    }
    registerToken(documentsByOccurrence, documentReferenceKey(document), {
      content: document.token,
      document_id: document.documentId,
      presentation: "inline",
      type: "document",
    });
  }
  for (const skill of skillReferences) {
    const segment = {
      content: skill.token,
      manifest_version: skill.manifestVersion,
      skill_id: skill.skillId,
      target: skill.target,
      type: "skill" as const,
    };
    const queued = skillSegmentsByToken.get(skill.token) ?? [];
    queued.push(segment);
    skillSegmentsByToken.set(skill.token, queued);
  }
  const tokens = [
    ...segmentsByToken.keys(),
    ...documentReferences.map(({ token }) => token),
    ...skillSegmentsByToken.keys(),
  ];
  const segments: TeamHubMessageSegment[] = [];
  let cursor = 0;

  for (const match of findTeamHubMessageTokenMatches(text, tokens)) {
    const { index, token } = match;
    const queuedSkills = skillSegmentsByToken.get(token);
    const structuredSegment =
      segmentsByToken.get(token) ??
      documentsByOccurrence.get(documentReferenceKey(match)) ??
      queuedSkills?.shift();
    if (!structuredSegment) {
      continue;
    }
    if (index > cursor) {
      segments.push({ content: text.slice(cursor, index), type: "text" });
    }
    segments.push(structuredSegment);
    cursor = index + token.length;
  }
  if (cursor < text.length) {
    segments.push({ content: text.slice(cursor), type: "text" });
  }
  return segments.length ? segments : [{ content: text, type: "text" }];
}

function registerToken(
  segmentsByToken: Map<string, TeamHubMessageSegment>,
  token: string,
  segment: TeamHubMessageSegment,
) {
  const existing = segmentsByToken.get(token);
  if (existing && JSON.stringify(existing) !== JSON.stringify(segment)) {
    throw new Error(`Message token ${token} matches more than one reference.`);
  }
  segmentsByToken.set(token, segment);
}

function isTeamHubMessageSegment(
  value: unknown,
): value is TeamHubMessageSegment {
  if (!isRecord(value) || !validContent(value.content)) {
    return false;
  }
  switch (value.type) {
    case "text":
      return hasExactKeys(value, ["content", "type"]);
    case "reference":
      return (
        hasExactKeys(value, ["content", "target", "target_type", "type"]) &&
        typeof value.target === "string" &&
        messageIdPattern.test(value.target) &&
        (value.target_type === "user" || value.target_type === "agent")
      );
    case "file":
      return (
        hasExactKeys(value, [
          "content",
          "document_id",
          "document_version_id",
          "type",
        ]) &&
        typeof value.document_id === "string" &&
        messageIdPattern.test(value.document_id) &&
        typeof value.document_version_id === "string" &&
        messageIdPattern.test(value.document_version_id)
      );
    case "document":
      return (
        (hasExactKeys(value, ["content", "document_id", "type"]) ||
          hasExactKeys(value, [
            "content",
            "document_id",
            "presentation",
            "type",
          ])) &&
        typeof value.document_id === "string" &&
        messageIdPattern.test(value.document_id) &&
        (value.presentation === undefined ||
          value.presentation === "inline" ||
          value.presentation === "card" ||
          value.presentation === "canvas")
      );
    case "html_fragment":
      return (
        hasExactKeys(value, ["content", "html", "type"]) &&
        typeof value.content === "string" &&
        value.content.length <= 1024 &&
        typeof value.html === "string" &&
        value.html.trim() !== "" &&
        value.html.length <= 2_097_152
      );
    case "skill":
      return (
        hasExactKeys(value, [
          "content",
          "manifest_version",
          "skill_id",
          "target",
          "type",
        ]) &&
        typeof value.content === "string" &&
        /^\/\S+$/.test(value.content) &&
        typeof value.target === "string" &&
        messageIdPattern.test(value.target) &&
        typeof value.skill_id === "string" &&
        messageIdPattern.test(value.skill_id) &&
        typeof value.manifest_version === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(value.manifest_version)
      );
    default:
      return false;
  }
}

function validContent(value: unknown) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximumMessageLength
  );
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]) {
  const keys = Object.keys(value).sort();
  if (keys.length !== expected.length) {
    return false;
  }

  const sortedExpected = expected.slice().sort();
  for (let index = 0; index < sortedExpected.length; index += 1) {
    if (sortedExpected[index] !== keys[index]) {
      return false;
    }
  }
  return true;
}

function tokenBoundaryPattern(token: string) {
  const escaped = escapeRegExp(token);
  return /[\p{L}\p{N}_-]$/u.test(token)
    ? `(?:${escaped})(?![\\p{L}\\p{N}_-])`
    : `(?:${escaped})`;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
