import type { IconSvgElement } from "@/components/ui/icon";
import { startsMentionToken } from "@/features/teamhub/mention-boundary";
import {
  documentReferenceKey,
  findTeamHubMessageTokenMatches,
  teamHubActorMentionTokens,
  type TeamHubMessageDocumentReference,
  type TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { parseInternalRoomDocumentLink } from "@/features/rooms/files/document-detail-routes";

import type { MessageMentionQuery } from "./message-mentions";

export interface MessageDocumentOption {
  documentId: string;
  requiresRoomBinding?: boolean;
  name: string;
  tenantId?: string;
  updatedAt: string;
}

export function parseInternalDocumentLink(value: string, origin: string) {
  return parseInternalRoomDocumentLink(value, origin);
}

export type MessageSkillSource = "builtin" | "custom" | "local";
export type SkillSourceFilter = "all" | MessageSkillSource;

export type SlashPickerItem =
  | {
      kind: "skill";
      section: "recent" | "skills";
      skill: MessageSkillOption;
    }
  | {
      kind: "command";
      command: ComposerSlashCommand;
    };

export interface MessageSkillOption {
  agent: TeamHubActorRef;
  description?: string;
  /** Local native harness runtime (e.g. "codex", "claude", "pi", "antigravity"). */
  localRuntime?: string;
  /** Local native origin (e.g. "user", "antigravity", plugin name). */
  localOrigin?: string;
  /**
   * Set for Local Computer plugin skills that execute directly on the Computer
   * without a cloud TeamHub database `agent_skill_registrations` row.
   */
  localOnly?: boolean;
  manifestVersion: string;
  name: string;
  skillId: string;
  source?: MessageSkillSource;
  /** True (default) for TeamHub-bound skills that emit structured skill segments; false for local inherited skills. */
  structured?: boolean;
}

export type MessageSkillQuery = MessageMentionQuery & {
  /** Explicit mentioned Agent before `/`, implicit Direct Room peer, or null when browsing all Room Agents. */
  agent: TeamHubActorRef | null;
  /** True when the `/` token starts at the beginning of the draft (can pair with Room actions). */
  atLineStart?: boolean;
  /** True when an Agent was explicitly mentioned before `/`. */
  explicitAgent?: boolean;
  /** True when the skill target Agent is already in context (explicit mention or Direct Room peer). */
  scopedToAgent?: boolean;
};

export function skillOptionIdentityKey(skill: MessageSkillOption): string {
  return `${skill.agent.id}\u0000${skill.skillId}\u0000${skill.manifestVersion}`;
}

export function skillOptionRecentKey(skill: MessageSkillOption): string {
  return skill.structured === false
    ? skill.skillId
    : `${skill.skillId}\u0000${skill.manifestVersion}`;
}

export type ComposerSlashCommandMode = "action" | "prefix";
export type ComposerSlashCommandSection = "room" | "engine" | "session";
export type ComposerSlashBadge = "quotaHeavy" | "paidPlanOnly";

/** Room-level or runtime slash command displayed in its layered section under `/`. */
export interface ComposerSlashCommand {
  readonly id: string;
  /** Canonical trigger token starting with `/`, e.g. `"/jury"` or `"/goal"`. */
  readonly command: string;
  readonly title: string;
  readonly description: string;
  readonly hint?: string;
  readonly icon?: IconSvgElement;
  readonly shortcut?: string;
  readonly keywords?: readonly string[];
  /** `"prefix"` splices `/<cmd> ` into the draft without clearing; default `"action"` runs immediately. */
  readonly mode?: ComposerSlashCommandMode;
  readonly section?: ComposerSlashCommandSection;
  readonly badge?: ComposerSlashBadge;
  /** Set to `"never"` ONLY for destructive/state-mutating actions (e.g. `/clear`, `/new`, bare `/compact`). */
  readonly voiceRisk?: "never";
  readonly onSelect: (remainder: string) => void;
}

export type SlashCommandQuery = MessageMentionQuery & {
  /** Valid leading `/<slug>` commands already typed before this chained `/` token. */
  readonly precedingCommands?: readonly string[];
};

const CHAINED_PREFIX_TOKEN_PATTERN = /^\/([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
const MAX_PRECEDING_SLASH_COMMANDS = 7;

/**
 * Detects a leading or chained slash command query at the start of the composer
 * draft (e.g. `/`, `/go`, `/plan /gr`). Never fires in the middle of prose,
 * URLs, or filesystem paths like `/etc/hosts`.
 */
export function findSlashCommandQuery(
  body: string,
  cursor: number,
): SlashCommandQuery | null {
  const boundedCursor = Math.max(0, Math.min(cursor, body.length));
  const beforeCursor = body.slice(0, boundedCursor);
  const singleMatch = beforeCursor.match(/^\s*(\/([\p{L}\p{N}_-]*))$/u);
  if (singleMatch) {
    const fullToken = singleMatch[1]!;
    const query = singleMatch[2] ?? "";
    const start = boundedCursor - fullToken.length;
    return {
      start,
      end: boundedCursor,
      query,
    };
  }

  // Chained leading prefix query, e.g. `/plan /gr` or `/plan /grill-me /`.
  const chainedMatch = beforeCursor.match(
    /^(\s*(?:\/[a-zA-Z0-9][a-zA-Z0-9_-]*\s+)+)(\/([a-zA-Z0-9_-]*))$/,
  );
  if (!chainedMatch) return null;
  const prefixSegment = chainedMatch[1]!;
  const fullToken = chainedMatch[2]!;
  const query = chainedMatch[3] ?? "";
  const rawTokens = prefixSegment.trim().split(/\s+/);
  if (
    rawTokens.length === 0 ||
    rawTokens.length > MAX_PRECEDING_SLASH_COMMANDS
  ) {
    return null;
  }
  const precedingCommands: string[] = [];
  for (const token of rawTokens) {
    const tokenMatch = token.match(CHAINED_PREFIX_TOKEN_PATTERN);
    if (!tokenMatch) return null;
    precedingCommands.push(tokenMatch[1]!.toLowerCase());
  }
  const start = boundedCursor - fullToken.length;
  return {
    start,
    end: boundedCursor,
    query,
    precedingCommands,
  };
}

export function findSlashCommandCandidates(
  query: SlashCommandQuery | null,
  commands: readonly ComposerSlashCommand[],
): readonly ComposerSlashCommand[] {
  if (!query || commands.length === 0) return [];
  const preceding = query.precedingCommands;
  const isChained = Boolean(preceding && preceding.length > 0);
  const usedCommands = isChained ? new Set(preceding) : null;
  const normalized = query.query.toLocaleLowerCase();

  const eligible = commands.filter((item) => {
    const bare = item.command.replace(/^\/+/u, "").toLocaleLowerCase();
    if (isChained) {
      if (item.mode !== "prefix") return false;
      if (usedCommands?.has(bare)) return false;
    }
    if (!normalized) return true;
    const haystack = [
      bare,
      item.title,
      item.description,
      ...(item.keywords ?? []),
    ]
      .join(" ")
      .toLocaleLowerCase();
    return haystack.includes(normalized);
  });

  return eligible;
}

/** Matches a submitted draft like `/jury` or `/jury Should we adopt X?`. */
export function parseSlashCommandSubmission(
  body: string,
  commands: readonly ComposerSlashCommand[],
): {
  readonly command: ComposerSlashCommand;
  readonly remainder: string;
} | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith("/") || commands.length === 0) return null;
  const match = trimmed.match(/^(\/[\p{L}\p{N}_-]+)(?:\s+([\s\S]*))?$/u);
  if (!match) return null;
  const token = (match[1] ?? "").toLocaleLowerCase();
  const remainder = (match[2] ?? "").trim();
  const found = commands.find(
    (item) => item.command.toLocaleLowerCase() === token,
  );
  return found ? { command: found, remainder } : null;
}

export interface DocumentSearchEntry {
  document: MessageDocumentOption;
  searchText: string;
}

export interface SkillSearchEntry {
  agentName: string;
  bareToken: string;
  description: string;
  name: string;
  origin: string;
  runtime: string;
  searchText: string;
  skill: MessageSkillOption;
  skillId: string;
}

export function buildDocumentTokenMap(
  options: readonly MessageDocumentOption[],
): ReadonlyMap<string, string> {
  const labels = buildUniqueTokenLabels({
    fallback: "document",
    itemKey: (item) => item.documentId,
    itemName: (item) => item.name,
    items: options,
    separator: "_",
  });
  const tokens = new Map<string, string>();
  for (const [key, label] of labels) {
    tokens.set(key, `@${label}`);
  }
  return tokens;
}

export function buildSkillTokenMap(
  options: readonly MessageSkillOption[],
): ReadonlyMap<string, string> {
  const byAgent = new Map<string, MessageSkillOption[]>();
  for (const skill of options) {
    const group = byAgent.get(skill.agent.id);
    if (group) group.push(skill);
    else byAgent.set(skill.agent.id, [skill]);
  }
  const tokens = new Map<string, string>();
  for (const [agentId, agentSkills] of byAgent) {
    const labels = buildUniqueTokenLabels({
      fallback: "skill",
      itemKey: skillOptionKey,
      itemName: (item) => item.name.toLocaleLowerCase(),
      items: agentSkills,
      separator: "-",
    });
    for (const [key, label] of labels) {
      tokens.set(`${agentId}\u0000${key}`, `/${label}`);
    }
  }
  return tokens;
}

export function lookupSkillToken(
  tokenMap: ReadonlyMap<string, string>,
  skill: MessageSkillOption,
) {
  return tokenMap.get(skillTokenMapKey(skill)) ?? "/skill";
}

export function buildDocumentSearchIndex(
  options: readonly MessageDocumentOption[],
): DocumentSearchEntry[] {
  if (options.length === 0) return [];
  const tokenMap = buildDocumentTokenMap(options);
  return options.map((document) => ({
    document,
    searchText:
      `${document.name} ${tokenMap.get(document.documentId) ?? "@document"}`.toLocaleLowerCase(),
  }));
}

export function buildSkillSearchIndex(
  options: readonly MessageSkillOption[],
  tokenMap: ReadonlyMap<string, string> = buildSkillTokenMap(options),
): SkillSearchEntry[] {
  if (options.length === 0) return [];
  return options.map((skill) => {
    const token = lookupSkillToken(tokenMap, skill).toLocaleLowerCase();
    const bareToken = token.replace(/^\/+/, "");
    const name = skill.name.toLocaleLowerCase();
    const skillId = skill.skillId.toLocaleLowerCase();
    const description = (skill.description ?? "").toLocaleLowerCase();
    const agentName = skill.agent.display_name.toLocaleLowerCase();
    const runtime = (skill.localRuntime ?? "").toLocaleLowerCase();
    const origin = (skill.localOrigin ?? "").toLocaleLowerCase();
    return {
      agentName,
      bareToken,
      description,
      name,
      origin,
      runtime,
      searchText: `${name} ${skillId} ${token}`,
      skill,
      skillId,
    };
  });
}

export function formatDocumentToken(
  document: MessageDocumentOption,
  options: readonly MessageDocumentOption[] = [document],
) {
  if (options.length === 1 && options[0]?.documentId === document.documentId) {
    return `@${normalizeTokenLabel(document.name, "document", "_")}`;
  }
  return buildDocumentTokenMap(options).get(document.documentId) ?? "@document";
}

export function formatSkillToken(
  skill: MessageSkillOption,
  options: readonly MessageSkillOption[] = [skill],
) {
  if (
    options.length === 1 &&
    skillTokenMapKey(options[0]!) === skillTokenMapKey(skill)
  ) {
    return `/${normalizeTokenLabel(skill.name.toLocaleLowerCase(), "skill", "-")}`;
  }
  const agentSkills = options.filter(
    (item) => item.agent.id === skill.agent.id,
  );
  const labels = buildUniqueTokenLabels({
    fallback: "skill",
    itemKey: skillOptionKey,
    itemName: (item) => item.name.toLocaleLowerCase(),
    items: agentSkills,
    separator: "-",
  });
  return `/${labels.get(skillOptionKey(skill)) ?? "skill"}`;
}

export function findMessageSkillQuery(
  body: string,
  cursor: number,
  mentions: TeamHubActorRef[],
  options?: {
    allowUnscoped?: boolean;
    directAgent?: TeamHubActorRef;
    mentionTokens?: Readonly<Record<string, string>>;
  },
): MessageSkillQuery | null {
  const boundedCursor = Math.max(0, Math.min(cursor, body.length));
  const beforeCursor = body.slice(0, boundedCursor);
  // The Skill token follows the same boundary as a Mention: a token starts at
  // the beginning, after punctuation, or after an unspaced script.
  const match = beforeCursor.match(/\/([\p{L}\p{N}_-]*)$/u);
  if (!match || !startsMentionToken(beforeCursor, match.index!)) return null;
  const query = match[1] ?? "";
  const start = match.index!;
  const prefix = body.slice(0, start);
  const atLineStart = /^\s*$/.test(prefix);
  const mentionedAgent = findNearestMentionedAgent(
    prefix,
    mentions,
    options?.mentionTokens,
  );
  if (mentionedAgent) {
    return {
      agent: mentionedAgent,
      atLineStart: false,
      end: boundedCursor,
      explicitAgent: true,
      query,
      scopedToAgent: true,
      start,
    };
  }
  if (options?.directAgent?.kind === "agent") {
    return {
      agent: options.directAgent,
      atLineStart,
      end: boundedCursor,
      explicitAgent: false,
      query,
      scopedToAgent: true,
      start,
    };
  }
  if (options?.allowUnscoped) {
    return {
      agent: null,
      atLineStart,
      end: boundedCursor,
      explicitAgent: false,
      query,
      scopedToAgent: false,
      start,
    };
  }
  return null;
}

export function findDocumentCandidates(
  query: MessageMentionQuery | null,
  options: readonly MessageDocumentOption[],
  searchIndex?: readonly DocumentSearchEntry[],
) {
  if (!query || options.length === 0) return [];
  const normalized = query.query.toLocaleLowerCase();
  if (!normalized) return [...options];
  if (searchIndex) {
    const matched: MessageDocumentOption[] = [];
    for (const entry of searchIndex) {
      if (entry.searchText.includes(normalized)) {
        matched.push(entry.document);
      }
    }
    return matched;
  }
  const tokenMap = buildDocumentTokenMap(options);
  return options.filter((document) =>
    `${document.name} ${tokenMap.get(document.documentId) ?? "@document"}`
      .toLocaleLowerCase()
      .includes(normalized),
  );
}

export function findSkillCandidates(
  query: MessageSkillQuery | null,
  options: readonly MessageSkillOption[],
  searchIndex?: readonly SkillSearchEntry[],
  sourceFilter: SkillSourceFilter = "all",
) {
  if (!query || options.length === 0) return [];
  const normalized = query.query.toLocaleLowerCase();
  const matchesScope = (skill: MessageSkillOption) => {
    if (query.agent && skill.agent.id !== query.agent.id) return false;
    if (sourceFilter !== "all") {
      const effectiveSource: MessageSkillSource = skill.source ?? "custom";
      if (effectiveSource !== sourceFilter) return false;
    }
    return true;
  };
  if (!normalized) {
    return options.filter(matchesScope);
  }

  const entries = searchIndex ?? buildSkillSearchIndex(options);
  const scored: Array<{ rank: number; skill: MessageSkillOption }> = [];
  for (const entry of entries) {
    if (!matchesScope(entry.skill)) continue;

    let rank = -1;
    if (
      entry.bareToken.startsWith(normalized) ||
      entry.name.startsWith(normalized)
    ) {
      rank = 0;
    } else if (
      entry.bareToken.includes(normalized) ||
      entry.name.includes(normalized) ||
      entry.skillId.includes(normalized)
    ) {
      rank = 1;
    } else if (
      entry.description.includes(normalized) ||
      entry.agentName.includes(normalized) ||
      entry.runtime.includes(normalized) ||
      entry.origin.includes(normalized)
    ) {
      rank = 2;
    }
    if (rank >= 0) {
      scored.push({ rank, skill: entry.skill });
    }
  }
  scored.sort(
    (left, right) =>
      left.rank - right.rank ||
      left.skill.name.localeCompare(right.skill.name) ||
      left.skill.agent.display_name.localeCompare(
        right.skill.agent.display_name,
      ),
  );
  return scored.map((entry) => entry.skill);
}

export function replaceComposerToken(
  body: string,
  query: MessageMentionQuery,
  token: string,
) {
  const suffix = body.slice(query.end);
  const separator = !suffix || !/^[\s.,!?;:()[\]{}]/.test(suffix) ? " " : "";
  const replacement = `${token}${separator}`;
  return {
    body: `${body.slice(0, query.start)}${replacement}${suffix}`,
    cursor: query.start + replacement.length,
  };
}

export function activeDocumentReferences<
  T extends TeamHubMessageDocumentReference,
>(body: string, references: T[]) {
  const byKey = new Map(
    references.map((ref) => [documentReferenceKey(ref), ref]),
  );
  return findTeamHubMessageTokenMatches(
    body,
    references.map((ref) => ref.token),
  ).flatMap((match) => byKey.get(documentReferenceKey(match)) ?? []);
}

/** Keep a pick attached to its occurrence when identical literal text is
 * inserted or deleted on either side. A deleted pick never moves to a copy. */
export function editDocumentReferences(
  before: string,
  after: string,
  caret: number,
  references: TeamHubMessageDocumentReference[],
  picked?: { start: number; documentId: string; token: string },
) {
  if (!references.length && !picked) return [];
  const tokens = references.map((ref) => ref.token);
  if (picked) tokens.push(picked.token);
  const previous = findTeamHubMessageTokenMatches(before, tokens);
  const next = findTeamHubMessageTokenMatches(after, tokens);
  // A single unambiguous token also survives replacement of surrounding
  // prose in one edit (e.g. composition or a whole-value change).
  if (
    !picked &&
    previous.length === 1 &&
    next.length === 1 &&
    previous[0]!.token === next[0]!.token
  )
    return references;
  const selected = new Map(
    references.map((ref) => [documentReferenceKey(ref), ref]),
  );
  const delta = after.length - before.length;
  const previousCaret = caret - delta;
  const positions = new Map<number, TeamHubMessageDocumentReference>();
  for (const match of previous) {
    const ref = selected.get(documentReferenceKey(match));
    if (!ref) continue;
    if (match.index >= previousCaret) positions.set(match.index + delta, ref);
    else if (match.index + match.token.length <= caret)
      positions.set(match.index, ref);
  }
  if (picked) positions.set(picked.start, picked);
  return next.flatMap(({ index, token, occurrence }) => {
    const ref = positions.get(index);
    return ref?.token === token
      ? [
          {
            documentId: ref.documentId,
            token,
            ...(occurrence ? { occurrence } : {}),
          },
        ]
      : [];
  });
}

export function composerSkillHighlights(
  skillReferences: TeamHubMessageSkillReference[],
  skillOptions: MessageSkillOption[],
) {
  const skillsByTargetAndToken = new Map<string, MessageSkillOption>(
    skillReferences.flatMap((reference) => {
      const skill = skillOptions.find(
        (option) =>
          option.agent.id === reference.target &&
          option.manifestVersion === reference.manifestVersion &&
          option.skillId === reference.skillId,
      );
      return skill
        ? [[`${reference.target}\u0000${reference.token}`, skill] as const]
        : [];
    }),
  );
  // Also highlight local inherited skill tokens (which have no structured TeamHub skillReference).
  const localSkillTokens: string[] = [];
  if (skillOptions.some((option) => option.structured === false)) {
    const tokenMap = buildSkillTokenMap(skillOptions);
    for (const option of skillOptions) {
      if (option.structured !== false) continue;
      const token = lookupSkillToken(tokenMap, option);
      const key = `${option.agent.id}\u0000${token}`;
      if (!skillsByTargetAndToken.has(key)) {
        skillsByTargetAndToken.set(key, option);
        localSkillTokens.push(token);
      }
    }
  }

  return { skillsByTargetAndToken, localSkillTokens };
}

export function activeSkillReferences(
  body: string,
  references: TeamHubMessageSkillReference[],
  mentions: TeamHubActorRef[],
  defaultAgent?: TeamHubActorRef,
  mentionTokens?: Readonly<Record<string, string>>,
) {
  if (
    references.length === 0 ||
    (mentions.length === 0 && defaultAgent?.kind !== "agent")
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
  const referencesByTargetAndToken = new Map(
    references.map((reference) => [
      skillReferenceKey(reference.target, reference.token),
      reference,
    ]),
  );
  const activeReferences: TeamHubMessageSkillReference[] = [];
  const seen = new Set<string>();
  let activeAgentId: string | null =
    defaultAgent?.kind === "agent" ? defaultAgent.id : null;
  const tokens = new Set([
    ...actorsByToken.keys(),
    ...references.map((reference) => reference.token),
  ]);

  for (const match of findTeamHubMessageTokenMatches(body, tokens)) {
    const actor = actorsByToken.get(match.token);
    if (actor) {
      activeAgentId = actor.kind === "agent" ? actor.id : null;
      continue;
    }
    if (!activeAgentId) continue;
    const key = skillReferenceKey(activeAgentId, match.token);
    const reference = referencesByTargetAndToken.get(key);
    if (!reference || seen.has(key)) continue;
    activeReferences.push(reference);
    seen.add(key);
  }
  return activeReferences;
}

export function findNearestMentionedAgent(
  body: string,
  mentions: TeamHubActorRef[],
  mentionTokens?: Readonly<Record<string, string>>,
  defaultAgent?: TeamHubActorRef,
) {
  const actorsByToken = new Map(
    mentions.flatMap((actor) =>
      teamHubActorMentionTokens(actor, mentionTokens).map(
        (token) => [token, actor] as const,
      ),
    ),
  );
  let nearestActor: TeamHubActorRef | null = defaultAgent ?? null;
  for (const match of findTeamHubMessageTokenMatches(
    body,
    actorsByToken.keys(),
  )) {
    const actor = actorsByToken.get(match.token);
    if (actor) nearestActor = actor;
  }
  return nearestActor?.kind === "agent" ? nearestActor : null;
}

function skillReferenceKey(target: string, token: string) {
  return `${target}\u0000${token}`;
}

function normalizeTokenLabel(
  value: string,
  fallback: string,
  separator: "-" | "_",
) {
  const normalized = value
    .trim()
    .replace(/^[@/]+/, "")
    .replace(/\s+/g, separator)
    .replace(/[^\p{L}\p{N}_-]+/gu, separator)
    // Strip either separator from the edges: names can carry '-' or '_'.
    .replace(/^[_-]+|[_-]+$/g, "");
  return normalized || fallback;
}

function buildUniqueTokenLabels<T>({
  fallback,
  itemKey,
  itemName,
  items,
  separator,
}: {
  fallback: string;
  itemKey: (item: T) => string;
  itemName: (item: T) => string;
  items: readonly T[];
  separator: "-" | "_";
}) {
  const used = new Set<string>();
  const nextSuffixByBase = new Map<string, number>();
  const labelsByKey = new Map<string, string>();
  // The catalog and a freshly resolved link can describe the same Document.
  // Only distinct identities compete for a label; the latest metadata wins.
  const uniqueItems = new Map<string, T>();
  for (const item of items) {
    uniqueItems.set(itemKey(item), item);
  }
  const ordered = [...uniqueItems.values()].sort((left, right) =>
    compareTokenKeys(itemKey(left), itemKey(right)),
  );
  for (const item of ordered) {
    const base = normalizeTokenLabel(itemName(item), fallback, separator);
    let label = base;
    if (used.has(label)) {
      let suffix = nextSuffixByBase.get(base) ?? 2;
      label = `${base}${separator}${suffix}`;
      while (used.has(label)) {
        suffix += 1;
        label = `${base}${separator}${suffix}`;
      }
      nextSuffixByBase.set(base, suffix + 1);
    }
    used.add(label);
    labelsByKey.set(itemKey(item), label);
  }
  return labelsByKey;
}

function skillOptionKey(skill: MessageSkillOption) {
  return `${skill.skillId}\u0000${skill.manifestVersion}`;
}

function skillTokenMapKey(skill: MessageSkillOption) {
  return `${skill.agent.id}\u0000${skillOptionKey(skill)}`;
}

function compareTokenKeys(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}
