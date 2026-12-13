import type {
  CommandApproval,
  CommandDefinition,
  CommandTier,
} from "./command-definition.js";
import zhSynonyms from "./i18n/locales/zh-CN.synonyms.json" with { type: "json" };

export interface CapabilityBridge {
  readonly command: string;
  readonly intent_terms: readonly string[];
  readonly recommended_invocation: string;
}

interface SynonymsCatalog {
  readonly schema_version: number;
  readonly domains: Readonly<Record<string, readonly string[]>>;
  readonly commands: Readonly<Record<string, readonly string[]>>;
  readonly bridges: readonly CapabilityBridge[];
}

export interface CapabilityMatch {
  readonly command: string;
  readonly domain: string;
  readonly description: string;
  readonly tier: CommandTier;
  readonly read_only: boolean;
  readonly approval: CommandApproval;
  readonly usage: string;
  readonly recommended_invocation?: string;
  readonly schema_command: string;
  readonly score: number;
  readonly matched_terms?: readonly string[];
}

export interface CapabilitySearchResult {
  readonly query: string;
  readonly domain?: string;
  readonly tier?: CommandTier;
  readonly total_matches: number;
  readonly matches: readonly CapabilityMatch[];
}

export interface CapabilitySearchOptions {
  readonly domain?: string;
  readonly tier?: CommandTier;
  readonly limit?: number;
  readonly resolveApproval: (
    definition: Pick<CommandDefinition, "command" | "readOnly" | "approval">,
  ) => CommandApproval;
}

const catalog = zhSynonyms as SynonymsCatalog;
const HAN_RUN = /\p{Script=Han}+/gu;
const LATIN_TOKEN = /[a-z0-9][a-z0-9._-]*/gu;

export function resolveCommandTier(
  definition: Pick<
    CommandDefinition,
    "command" | "readOnly" | "approval" | "tier"
  >,
  approval: CommandApproval,
): CommandTier {
  if (definition.tier) return definition.tier;
  if (definition.readOnly) return "A";
  if (approval === "confirm") return "C";
  return "B";
}

function splitLatinTokens(text: string): string[] {
  const lower = text.toLowerCase();
  const raw = lower.match(LATIN_TOKEN) ?? [];
  const tokens = new Set<string>();
  for (const token of raw) {
    tokens.add(token);
    for (const part of token.split(/[._-]+/u)) {
      if (part.length >= 2) tokens.add(part);
    }
  }
  return [...tokens];
}

function extractHanRuns(text: string): string[] {
  return text.match(HAN_RUN) ?? [];
}

function hanBigrams(runs: readonly string[]): string[] {
  const grams = new Set<string>();
  for (const run of runs) {
    if (run.length <= 1) continue;
    grams.add(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      grams.add(run.slice(i, i + 2));
    }
  }
  return [...grams];
}

function firstUsageLine(definition: CommandDefinition): string {
  const first = definition.usage[0] ?? "[flags]";
  return first.startsWith("teamhub ")
    ? first
    : `teamhub ${definition.command.join(" ")} ${first}`;
}

interface IndexedEntry {
  readonly key: string;
  readonly domain: string;
  readonly definition: CommandDefinition;
  readonly approval: CommandApproval;
  readonly tier: CommandTier;
  readonly commandText: string;
  readonly englishBlob: string;
  readonly englishTokens: ReadonlySet<string>;
  readonly tagTerms: readonly string[];
  readonly zhTerms: readonly string[];
  readonly bridges: readonly CapabilityBridge[];
}

function buildIndex(
  definitions: readonly CommandDefinition[],
  resolveApproval: CapabilitySearchOptions["resolveApproval"],
): IndexedEntry[] {
  const bridgesByCommand = new Map<string, CapabilityBridge[]>();
  for (const bridge of catalog.bridges) {
    const list = bridgesByCommand.get(bridge.command) ?? [];
    list.push(bridge);
    bridgesByCommand.set(bridge.command, list);
  }

  return definitions.map((definition) => {
    const key = definition.command.join(" ");
    const domain = definition.command[0] ?? "";
    const approval = resolveApproval(definition);
    const tier = resolveCommandTier(definition, approval);
    const commandBridges = bridgesByCommand.get(key) ?? [];

    const tagTerms = [
      ...(definition.discoveryTags ?? []),
      ...(definition.discoveryAliases ?? []),
      ...commandBridges.flatMap((bridge) =>
        bridge.intent_terms.filter((term) => !/\p{Script=Han}/u.test(term)),
      ),
    ].map((term) => term.toLowerCase());

    const zhTerms = [
      ...(catalog.commands[key] ?? []),
      ...(catalog.domains[domain] ?? []),
      ...commandBridges.flatMap((bridge) =>
        bridge.intent_terms.filter((term) => /\p{Script=Han}/u.test(term)),
      ),
    ];

    const optionNames = Object.keys(definition.options).map((flag) =>
      flag.replace(/^-+/u, ""),
    );
    const englishParts = [
      key,
      definition.toolName.replaceAll("_", " "),
      definition.description,
      ...tagTerms,
      ...optionNames,
      ...(definition.arguments ?? []),
    ];
    const englishBlob = englishParts.join(" ").toLowerCase();
    const englishTokens = new Set(splitLatinTokens(englishBlob));

    return {
      key,
      domain,
      definition,
      approval,
      tier,
      commandText: key.toLowerCase(),
      englishBlob,
      englishTokens,
      tagTerms,
      zhTerms,
      bridges: commandBridges,
    };
  });
}

let cachedDefinitionsRef: readonly CommandDefinition[] | undefined;
let cachedIndex: IndexedEntry[] | undefined;

function getIndex(
  definitions: readonly CommandDefinition[],
  resolveApproval: CapabilitySearchOptions["resolveApproval"],
): IndexedEntry[] {
  if (cachedDefinitionsRef === definitions && cachedIndex) {
    return cachedIndex;
  }
  cachedDefinitionsRef = definitions;
  cachedIndex = buildIndex(definitions, resolveApproval);
  return cachedIndex;
}

export function searchCapabilities(
  rawQuery: string,
  definitions: readonly CommandDefinition[],
  options: CapabilitySearchOptions,
): CapabilitySearchResult {
  const query = rawQuery.trim();
  const normalizedQuery = query.toLowerCase();
  const limit = Math.max(1, Math.min(30, options.limit ?? 5));
  const domainFilter = options.domain?.trim().toLowerCase();
  const tierFilter = options.tier;

  const queryLatinTokens = splitLatinTokens(normalizedQuery);
  const queryHanRuns = extractHanRuns(query);
  const queryHanBigrams = hanBigrams(queryHanRuns);

  const index = getIndex(definitions, options.resolveApproval);
  const scored: CapabilityMatch[] = [];

  for (const entry of index) {
    if (domainFilter && entry.domain.toLowerCase() !== domainFilter) continue;
    if (tierFilter && entry.tier !== tierFilter) continue;

    let score = 0;
    const matchedTerms = new Set<string>();

    // 1. Direct command / exact phrase matches
    if (entry.commandText === normalizedQuery) {
      score += 120;
      matchedTerms.add(entry.key);
    } else if (
      normalizedQuery.length >= 2 &&
      entry.commandText.includes(normalizedQuery)
    ) {
      score += 65;
      matchedTerms.add(entry.key);
    } else if (
      normalizedQuery.length >= 3 &&
      entry.englishBlob.includes(normalizedQuery)
    ) {
      score += 36;
      matchedTerms.add(normalizedQuery);
    }

    // 2. English tag / alias matches
    for (const tag of entry.tagTerms) {
      if (tag === normalizedQuery) {
        score += 70;
        matchedTerms.add(tag);
      } else if (
        normalizedQuery.length >= 3 &&
        (tag.includes(normalizedQuery) || normalizedQuery.includes(tag))
      ) {
        score += 30;
        matchedTerms.add(tag);
      }
    }

    // 3. English token overlap
    let tokenHits = 0;
    for (const token of queryLatinTokens) {
      if (entry.definition.command.includes(token)) {
        score += 32;
        tokenHits += 1;
        matchedTerms.add(token);
      } else if (entry.englishTokens.has(token)) {
        score += 18;
        tokenHits += 1;
        matchedTerms.add(token);
      } else if (token.length >= 3) {
        for (const candidate of entry.englishTokens) {
          if (candidate.startsWith(token) || candidate.includes(token)) {
            score += 9;
            tokenHits += 1;
            matchedTerms.add(candidate);
            break;
          }
        }
      }
    }
    if (queryLatinTokens.length > 1 && tokenHits === queryLatinTokens.length) {
      score += 24;
    }

    // 4. Chinese synonym & phrase matches (offline zh-CN.synonyms.json)
    if (queryHanRuns.length > 0) {
      const commandSpecificZh = new Set(catalog.commands[entry.key] ?? []);
      const bridgeZh = new Set(
        entry.bridges.flatMap((bridge) =>
          bridge.intent_terms.filter((term) => /\p{Script=Han}/u.test(term)),
        ),
      );
      for (const term of entry.zhTerms) {
        const specificityBonus =
          commandSpecificZh.has(term) || bridgeZh.has(term) ? 1.5 : 1.0;
        if (queryHanRuns.some((run) => run === term)) {
          score += Math.round(75 * specificityBonus);
          matchedTerms.add(term);
        } else if (
          queryHanRuns.some((run) => run.includes(term) || term.includes(run))
        ) {
          score += Math.round(40 * specificityBonus);
          matchedTerms.add(term);
        } else {
          let bigramMatches = 0;
          for (const gram of queryHanBigrams) {
            if (term.includes(gram)) bigramMatches += 1;
          }
          if (bigramMatches > 0) {
            score += Math.round(
              Math.min(28, bigramMatches * 12) * specificityBonus,
            );
            matchedTerms.add(term);
          }
        }
      }
    }

    // 5. Bridge matching (e.g. image-gen / video-gen --provider local)
    let recommendedInvocation: string | undefined;
    for (const bridge of entry.bridges) {
      let bridgeHits = 0;
      for (const term of bridge.intent_terms) {
        const lower = term.toLowerCase();
        if (
          normalizedQuery.includes(lower) ||
          queryLatinTokens.includes(lower) ||
          queryHanRuns.some((run) => run.includes(term))
        ) {
          bridgeHits += 1;
          matchedTerms.add(term);
        }
      }
      if (bridgeHits > 0) {
        score += 35 + Math.min(30, bridgeHits * 10);
        recommendedInvocation = bridge.recommended_invocation;
      }
    }

    if (score <= 0) continue;

    // Prefer primary commands (e.g. `automation ...`) over compatibility
    // aliases (e.g. `routine ...`) unless the caller explicitly queries the
    // alias domain or restricts --domain to it.
    if (
      entry.definition.compatibilityAlias &&
      domainFilter !== entry.domain.toLowerCase() &&
      !normalizedQuery.includes(entry.domain.toLowerCase())
    ) {
      score = Math.max(1, Math.round(score * 0.65));
    }

    scored.push({
      command: entry.key,
      domain: entry.domain,
      description: entry.definition.description,
      tier: entry.tier,
      read_only: entry.definition.readOnly,
      approval: entry.approval,
      usage: firstUsageLine(entry.definition),
      ...(recommendedInvocation
        ? { recommended_invocation: recommendedInvocation }
        : {}),
      schema_command: `teamhub ${entry.key} --schema --json`,
      score,
      ...(matchedTerms.size > 0
        ? { matched_terms: [...matchedTerms].slice(0, 6) }
        : {}),
    });
  }

  scored.sort(
    (left, right) =>
      right.score - left.score ||
      left.command.split(" ").length - right.command.split(" ").length ||
      (left.command < right.command
        ? -1
        : left.command > right.command
          ? 1
          : 0),
  );

  return {
    query,
    ...(domainFilter ? { domain: domainFilter } : {}),
    ...(tierFilter ? { tier: tierFilter } : {}),
    total_matches: scored.length,
    matches: scored.slice(0, limit),
  };
}
