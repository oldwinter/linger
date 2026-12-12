import { startsMentionToken } from "@/features/teamhub/mention-boundary";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import {
  findTeamHubMessageTokenMatches,
  formatTeamHubMentionToken,
  teamHubActorMentionTokens,
  teamHubMentionTokenAliases,
} from "@/features/teamhub/teamhub-message-content";

export interface MessageMentionQuery {
  end: number;
  query: string;
  start: number;
}

export function formatMentionToken(actor: TeamHubActorRef) {
  return formatTeamHubMentionToken(actor);
}

export function lookupMentionToken(
  actor: TeamHubActorRef,
  mentionTokens?:
    | Readonly<Record<string, string>>
    | ReadonlyMap<string, string>,
): string {
  const custom = isReadonlyStringMap(mentionTokens)
    ? mentionTokens.get(actor.id)
    : mentionTokens?.[actor.id];
  const trimmed = custom?.trim();
  return trimmed || formatMentionToken(actor);
}

function isReadonlyStringMap(
  value:
    | Readonly<Record<string, string>>
    | ReadonlyMap<string, string>
    | undefined,
): value is ReadonlyMap<string, string> {
  return value instanceof Map;
}

/**
 * Builds deterministic, collision-free mention tokens for the current picker
 * options. Actors with a unique base token keep `@Name`; actors that collide
 * on their base token or legacy alias receive `@Name (Qualifier)` (using their
 * host Computer short label when available) with a deterministic numeric suffix
 * if a qualifier itself collides.
 */
export function buildMentionTokenMap(
  options: readonly TeamHubActorRef[],
  qualifiers?: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const tokens = new Map<string, string>();
  if (options.length === 0) return tokens;

  const uniqueOptions: TeamHubActorRef[] = [];
  const seenIds = new Set<string>();
  for (const actor of options) {
    if (!actor?.id || seenIds.has(actor.id)) continue;
    seenIds.add(actor.id);
    uniqueOptions.push(actor);
  }

  const aliasOwners = new Map<string, Set<string>>();
  for (const actor of uniqueOptions) {
    for (const alias of teamHubMentionTokenAliases(actor)) {
      let owners = aliasOwners.get(alias);
      if (!owners) {
        owners = new Set<string>();
        aliasOwners.set(alias, owners);
      }
      owners.add(actor.id);
    }
  }

  const usedTokens = new Set<string>();
  const colliding: TeamHubActorRef[] = [];
  for (const actor of uniqueOptions) {
    const aliases = teamHubMentionTokenAliases(actor);
    const hasCollision = aliases.some(
      (alias) => (aliasOwners.get(alias)?.size ?? 0) > 1,
    );
    if (!hasCollision) {
      const base = formatMentionToken(actor);
      tokens.set(actor.id, base);
      usedTokens.add(base);
    } else {
      colliding.push(actor);
    }
  }

  if (colliding.length === 0) return tokens;

  // Deterministic tie-breaking by actor ID ensures the same actors receive the
  // same disambiguated tokens regardless of API/list ordering.
  const orderedColliding = [...colliding].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
  for (const actor of orderedColliding) {
    const base = formatMentionToken(actor);
    const qualifier = sanitizeMentionQualifier(qualifiers?.get(actor.id));
    let candidate = qualifier ? `${base} (${qualifier})` : `${base} (1)`;
    if (!qualifier || usedTokens.has(candidate)) {
      let suffix = qualifier ? 2 : 1;
      while (true) {
        candidate = qualifier
          ? `${base} (${qualifier} ${suffix})`
          : `${base} (${suffix})`;
        if (!usedTokens.has(candidate)) break;
        suffix += 1;
      }
    }
    tokens.set(actor.id, candidate);
    usedTokens.add(candidate);
  }

  return tokens;
}

export function findMessageMentionQuery(
  body: string,
  cursor: number,
): MessageMentionQuery | null {
  const boundedCursor = Math.max(0, Math.min(cursor, body.length));
  const beforeCursor = body.slice(0, boundedCursor);
  // Chinese, Japanese and Korean prose has no spaces, so `@` after a Han
  // character still starts a mention; a word in a script that does use spaces,
  // a number, or a path or address character before it keeps the `@` literal.
  const match = beforeCursor.match(/@([\p{L}\p{N}_-]*)$/u);

  if (!match || !startsMentionToken(beforeCursor, match.index!)) {
    return null;
  }

  const query = match[1] ?? "";
  return { end: boundedCursor, query, start: match.index! };
}

export function findMessageMentionCandidates(
  query: MessageMentionQuery | null,
  options: readonly TeamHubActorRef[],
  extraSearchTextByActorId?: ReadonlyMap<string, string>,
) {
  if (!query || options.length === 0) {
    return [];
  }

  const normalizedQuery = query.query.toLocaleLowerCase();
  if (!normalizedQuery) {
    return [...options];
  }
  return options.filter((actor) => {
    const baseText = mentionSearchText(actor);
    if (baseText.includes(normalizedQuery)) return true;
    const extra = extraSearchTextByActorId?.get(actor.id);
    return Boolean(
      extra && extra.toLocaleLowerCase().includes(normalizedQuery),
    );
  });
}

export function replaceMessageMention(
  body: string,
  query: MessageMentionQuery,
  actor: TeamHubActorRef,
  token = formatMentionToken(actor),
) {
  const suffix = body.slice(query.end);
  const separator = !suffix || !/^[\s.,!?;:()[\]{}]/.test(suffix) ? " " : "";
  const replacement = `${token}${separator}`;
  return {
    body: `${body.slice(0, query.start)}${replacement}${suffix}`,
    cursor: query.start + replacement.length,
  };
}

/**
 * Drops mentions of people who are no longer in the room, and lifts their
 * tokens out of the unsent text. A name that is still a member stays.
 * `caret` is mapped onto the text that remains.
 */
export function omitDepartedMentions(
  body: string,
  mentions: readonly TeamHubActorRef[],
  memberIds: ReadonlySet<string>,
  caret = body.length,
  mentionTokens?: Readonly<Record<string, string>>,
): { body: string; caret: number; mentions: TeamHubActorRef[] } {
  const departed = mentions.filter((actor) => !memberIds.has(actor.id));
  if (departed.length === 0) {
    return { body, caret, mentions: [...mentions] };
  }
  const matches = findTeamHubMessageTokenMatches(
    body,
    departed.flatMap((actor) =>
      teamHubActorMentionTokens(actor, mentionTokens),
    ),
  );
  let next = body;
  let cursor = caret;
  for (const match of [...matches].reverse()) {
    const end = match.index + match.token.length;
    next = `${next.slice(0, match.index)}${next.slice(end)}`;
    cursor = mapCaret(cursor, match.index, end);
    const joined = tidyJoin(next, match.index);
    if (joined.removed > 0) {
      next = joined.body;
      cursor = mapCaret(cursor, joined.at, joined.at + joined.removed);
    }
  }
  return {
    body: next,
    caret: cursor,
    mentions: mentions.filter((actor) => memberIds.has(actor.id)),
  };
}

function mapCaret(caret: number, start: number, end: number) {
  if (caret >= end) return caret - (end - start);
  if (caret > start) return start;
  return caret;
}

/** One space where a lifted token left a gap, including before punctuation. */
function tidyJoin(body: string, at: number) {
  if (body[at - 1] === " " && body[at] === " ") {
    return {
      at,
      body: `${body.slice(0, at)}${body.slice(at + 1)}`,
      removed: 1,
    };
  }
  if (at === 0 && body[0] === " ") {
    return { at: 0, body: body.slice(1), removed: 1 };
  }
  if (body[at - 1] === " " && /^[.,!?;:]/u.test(body[at] ?? "")) {
    return {
      at: at - 1,
      body: `${body.slice(0, at - 1)}${body.slice(at)}`,
      removed: 1,
    };
  }
  return { at, body, removed: 0 };
}

export function activeMessageMentions(
  body: string,
  mentions: TeamHubActorRef[],
  mentionTokens?: Readonly<Record<string, string>>,
) {
  if (mentions.length === 0) {
    return [];
  }
  const actorsByToken = new Map(
    mentions.flatMap((actor) =>
      teamHubActorMentionTokens(actor, mentionTokens).map(
        (token) => [token, actor] as const,
      ),
    ),
  );
  const orderedActors: TeamHubActorRef[] = [];
  const seen = new Set<string>();

  for (const match of findTeamHubMessageTokenMatches(
    body,
    actorsByToken.keys(),
  )) {
    const actor = actorsByToken.get(match.token);
    if (!actor || seen.has(actor.id)) {
      continue;
    }
    orderedActors.push(actor);
    seen.add(actor.id);
  }

  return orderedActors;
}

function mentionSearchText(actor: TeamHubActorRef) {
  return formatMentionToken(actor).slice(1).toLocaleLowerCase();
}

function sanitizeMentionQualifier(raw: string | undefined): string {
  if (!raw) return "";
  return raw.replace(/[()]/g, "").replace(/\s+/g, " ").trim();
}
