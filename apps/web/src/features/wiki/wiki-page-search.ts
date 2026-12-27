/**
 * How much raw Markdown a page contributes to one search. A page beyond this
 * length is still findable by name or description, but its tail is not scanned.
 */
export const WIKI_SEARCH_BODY_LIMIT = 16_384;

/** Characters kept on each side of a body match in the shown snippet. */
const SNIPPET_RADIUS = 60;

export interface WikiSearchPage {
  /** The page body after `wikiSearchText`, not raw Markdown. */
  body: string;
  description: string;
  title: string;
}

export interface WikiSearchMatch {
  /** Set only when the body matched, so a name match keeps its description. */
  snippet?: string;
}

export type WikiSearchRetrievalMode = "hybrid" | "lexical" | "local";
export type WikiSearchItemSource = "local" | "hybrid" | "semantic" | "lexical";

export interface WikiLocalSearchItem {
  collection: string;
  href: string;
  key: string;
  snippet: string;
  title: string;
}

export interface WikiServerSearchHit {
  collection: string;
  document_id?: string;
  heading?: string;
  match_source: "hybrid" | "semantic" | "lexical";
  page_key: string;
  score: number;
  snippet: string;
  title: string;
}

export interface WikiMergedSearchItem {
  collection: string;
  heading?: string;
  href: string;
  key: string;
  matchSource: WikiSearchItemSource;
  score?: number;
  snippet: string;
  title: string;
}

export interface WikiMergedSearchGroup {
  collection: string;
  label: string;
  matches: WikiMergedSearchItem[];
}

export interface MergeWikiSearchOptions {
  collectionOrder?: readonly string[];
  isHidden?: (normalizedKey: string) => boolean;
  labelForCollection: (collection: string) => string;
  localItems: readonly WikiLocalSearchItem[];
  resolveServerHref: (hit: WikiServerSearchHit) => string | undefined;
  serverHits?: readonly WikiServerSearchHit[];
}

/**
 * Matches a Wiki page name, description, or body, case-insensitively. Name and
 * description win over the body; a body-only match returns one bounded snippet
 * around the first hit.
 */
export function matchWikiPage(
  page: WikiSearchPage,
  query: string,
): WikiSearchMatch | undefined {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  if (`${page.title} ${page.description}`.toLowerCase().includes(needle))
    return {};
  const index = page.body.toLowerCase().indexOf(needle);
  if (index === -1) return undefined;
  return { snippet: snippetAround(page.body, index, needle.length) };
}

/**
 * Reduces Markdown to the words a reader sees, capped so a large page never
 * slows a keystroke. The cap applies to the raw text first because stripping
 * is the expensive part.
 */
export function wikiSearchText(markdown: string): string {
  const source = markdown.slice(0, WIKI_SEARCH_BODY_LIMIT);
  return source
    .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, " ")
    .replace(/^[ \t]*(?:```|~~~)[^\n]*$/gmu, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/<[^>]+>/gu, " ")
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gmu, " ")
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d{1,3}[.)])[ \t]+/gmu, "")
    .replace(/(\*\*|__|~~|\*)/gu, "")
    .replace(/\|/gu, " ")
    .replace(/`/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Normalizes a Wiki page path into a stable lowercase comparison key. */
export function normalizeWikiSearchKey(
  path: string | null | undefined,
): string {
  if (typeof path !== "string") return "";
  return path
    .trim()
    .replace(/^\/+/u, "")
    .replace(/\.md$/iu, "")
    .replace(/\/index$/iu, "")
    .toLowerCase();
}

/** Formats a custom collection slug into a readable title when no built-in label applies. */
export function formatWikiCollectionSlug(
  collection: string | null | undefined,
): string {
  if (typeof collection !== "string") return "";
  const cleaned = collection.trim().replace(/[-_]+/gu, " ");
  if (!cleaned) return "";
  return cleaned.replace(/\b\w/gu, (char) => char.toUpperCase());
}

/**
 * Merges instant client-side matches with debounced server hybrid/semantic hits,
 * deduplicating by normalized page key, preserving hidden-page decisions, and
 * grouping results across both built-in and custom collections.
 */
export function mergeWikiSearchResults(options: MergeWikiSearchOptions): {
  flatItems: WikiMergedSearchItem[];
  groups: WikiMergedSearchGroup[];
  totalMatches: number;
} {
  const defaultOrder = options.collectionOrder ?? [
    "projects",
    "topics",
    "adrs",
    "runbooks",
    "ideas",
    "contacts",
    "clients",
  ];
  const mergedByKey = new Map<
    string,
    { item: WikiMergedSearchItem; order: number; serverRank?: number }
  >();
  let insertionOrder = 0;

  for (const local of options.localItems) {
    const key = normalizeWikiSearchKey(local.key);
    if (!key || options.isHidden?.(key) || mergedByKey.has(key)) continue;
    mergedByKey.set(key, {
      item: {
        collection: local.collection.toLowerCase(),
        href: local.href,
        key: local.key,
        matchSource: "local",
        snippet: local.snippet,
        title: local.title,
      },
      order: insertionOrder,
    });
    insertionOrder += 1;
  }

  const serverHits = Array.isArray(options.serverHits)
    ? options.serverHits
    : [];
  for (let rank = 0; rank < serverHits.length; rank += 1) {
    const hit = serverHits[rank];
    if (!hit || typeof hit !== "object") continue;
    const rawPageKey = typeof hit.page_key === "string" ? hit.page_key : "";
    const key = normalizeWikiSearchKey(rawPageKey);
    if (!key || options.isHidden?.(key)) continue;
    const snippet = typeof hit.snippet === "string" ? hit.snippet.trim() : "";
    const title =
      (typeof hit.title === "string" ? hit.title.trim() : "") || rawPageKey;
    const collection =
      typeof hit.collection === "string" ? hit.collection.toLowerCase() : "";
    const matchSource =
      hit.match_source === "semantic" ||
      hit.match_source === "hybrid" ||
      hit.match_source === "lexical"
        ? hit.match_source
        : "lexical";
    const existing = mergedByKey.get(key);
    if (existing) {
      existing.serverRank = rank;
      existing.item = {
        ...existing.item,
        ...(hit.heading ? { heading: hit.heading } : {}),
        matchSource: matchSource === "semantic" ? "hybrid" : matchSource,
        score: hit.score,
        snippet: snippet || existing.item.snippet,
      };
      continue;
    }
    const href = options.resolveServerHref(hit);
    if (!href) continue;
    mergedByKey.set(key, {
      item: {
        collection,
        ...(hit.heading ? { heading: hit.heading } : {}),
        href,
        key,
        matchSource,
        score: hit.score,
        snippet,
        title,
      },
      order: insertionOrder,
      serverRank: rank,
    });
    insertionOrder += 1;
  }

  const byCollection = new Map<
    string,
    Array<{ item: WikiMergedSearchItem; order: number; serverRank?: number }>
  >();
  for (const record of mergedByKey.values()) {
    const bucket = byCollection.get(record.item.collection) ?? [];
    bucket.push(record);
    byCollection.set(record.item.collection, bucket);
  }

  const seenCollections = new Set<string>();
  const orderedCollections: string[] = [];
  for (const collection of defaultOrder) {
    if (byCollection.has(collection)) {
      seenCollections.add(collection);
      orderedCollections.push(collection);
    }
  }
  const extraCollections = [...byCollection.keys()]
    .filter((collection) => !seenCollections.has(collection))
    .sort((left, right) => left.localeCompare(right));
  orderedCollections.push(...extraCollections);

  const groups: WikiMergedSearchGroup[] = [];
  const flatItems: WikiMergedSearchItem[] = [];
  for (const collection of orderedCollections) {
    const records = byCollection.get(collection)!;
    records.sort((left, right) => {
      if (left.serverRank !== undefined && right.serverRank !== undefined) {
        return left.serverRank - right.serverRank;
      }
      if (left.serverRank !== undefined) return -1;
      if (right.serverRank !== undefined) return 1;
      return left.order - right.order;
    });
    const matches = records.map((record) => record.item);
    groups.push({
      collection,
      label: options.labelForCollection(collection),
      matches,
    });
    flatItems.push(...matches);
  }

  return {
    flatItems,
    groups,
    totalMatches: flatItems.length,
  };
}

function snippetAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(text.length, index + length + SNIPPET_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}
