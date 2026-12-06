import type postgres from "postgres";

import type { components as NodeServicesInternal } from "@linger/wire-contracts/node-services-internal/types";

import { tokenizeSearchText } from "../bm25.js";
import { truncateUtf16 } from "../text-truncate.js";
import { loadWikiGraphSubjectsForActor } from "./collector.js";
import { memoryDatabase } from "./database.js";
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  DEFAULT_WIKI_INTERACTIVE_TIMEOUT_MS,
  DEFAULT_WIKI_RERANK_CANDIDATE_LIMIT,
  formatHalfvecLiteral,
  type LocalRetrievalClient,
} from "./local-retrieval-client.js";
import { memoryLogger } from "./run-telemetry.js";
import { RRF_K } from "./search/rrf.js";

export type PersonalWikiSearchRequest =
  NodeServicesInternal["schemas"]["PersonalWikiSearchRequest"];
export type PersonalWikiSearchResponse =
  NodeServicesInternal["schemas"]["PersonalWikiSearchResponse"];
export type PersonalWikiSearchHit =
  NodeServicesInternal["schemas"]["PersonalWikiSearchHit"];
export type PersonalWikiRelatedRequest =
  NodeServicesInternal["schemas"]["PersonalWikiRelatedRequest"];
export type PersonalWikiRelatedResponse =
  NodeServicesInternal["schemas"]["PersonalWikiRelatedResponse"];
export type PersonalWikiRelatedPage =
  NodeServicesInternal["schemas"]["PersonalWikiRelatedPage"];

const DEFAULT_WIKI_SEARCH_LIMIT = 20;
const MAX_WIKI_SEARCH_LIMIT = 50;
const DEFAULT_WIKI_RELATED_LIMIT = 5;
const MAX_WIKI_RELATED_LIMIT = 20;
const WIKI_CHUNK_CANDIDATE_LIMIT = 40;
const WIKI_SNIPPET_MAX_CHARS = 220;
const WIKI_RERANK_PASSAGE_MAX_CHARS = 1_000;
const VECTOR_SEARCH_MIN_SIMILARITY = 0.2;
const RELATED_SEMANTIC_MIN_SIMILARITY = 0.3;
const TARGET_PAGE_EMBEDDING_SAMPLE_LIMIT = 8;

export interface WikiSemanticSearchDependencies {
  sql?: postgres.Sql;
  localRetrieval?: LocalRetrievalClient;
  loadSubjects?: typeof loadWikiGraphSubjectsForActor;
  now?: () => number;
}

interface WikiChunkHitRow {
  page_key: string;
  document_id: string | null;
  title: string;
  heading_path: string[];
  content: string;
  score: number;
}

interface WikiPageCandidate {
  pageKey: string;
  documentId?: string;
  collection: string;
  title: string;
  heading?: string;
  lexicalRank?: number;
  lexicalScore?: number;
  lexicalContent?: string;
  vectorRank?: number;
  vectorScore?: number;
  vectorContent?: string;
  rrfScore: number;
  titleBoost: number;
}

/** Extracts the top-level collection slug from a Wiki page key (works for built-in and custom collections). */
export function wikiCollectionFromPageKey(pageKey: string): string {
  const normalized = pageKey.trim().replace(/^\/+/u, "");
  const slash = normalized.indexOf("/");
  if (slash <= 0) return "general";
  return normalized.slice(0, slash).toLowerCase();
}

/** Normalizes a Wiki page key by trimming leading slashes and trailing `.md` or `/index`. */
export function normalizeWikiPageKey(pageKey: string): string {
  return pageKey
    .trim()
    .replace(/^\/+/u, "")
    .replace(/\.md$/iu, "")
    .replace(/\/index$/iu, "")
    .toLowerCase();
}

/** Parses a pgvector `halfvec`/`vector` text literal or numeric array into finite floats. */
export function parseHalfvecVector(value: unknown): number[] | undefined {
  if (Array.isArray(value)) {
    const out = new Array<number>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const n = Number(value[i]);
      if (!Number.isFinite(n)) return undefined;
      out[i] = n;
    }
    return out.length > 0 ? out : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return undefined;
  const parts = inner.split(",");
  const out = new Array<number>(parts.length);
  for (let i = 0; i < parts.length; i += 1) {
    const n = Number(parts[i]);
    if (!Number.isFinite(n)) return undefined;
    out[i] = n;
  }
  return out;
}

/** Computes the L2-normalized centroid of one or more equal-length embedding vectors. */
export function averageNormalizedVectors(
  vectors: readonly (readonly number[])[],
): number[] | undefined {
  if (vectors.length === 0) return undefined;
  const dims = vectors[0]!.length;
  if (dims === 0) return undefined;
  const sum = new Array<number>(dims).fill(0);
  let valid = 0;
  for (const vec of vectors) {
    if (vec.length !== dims) continue;
    valid += 1;
    for (let i = 0; i < dims; i += 1) {
      sum[i] = sum[i]! + vec[i]!;
    }
  }
  if (valid === 0) return undefined;
  let normSq = 0;
  for (let i = 0; i < dims; i += 1) {
    sum[i] = sum[i]! / valid;
    normSq += sum[i]! * sum[i]!;
  }
  const norm = Math.sqrt(normSq);
  if (!Number.isFinite(norm) || norm <= 0) return undefined;
  for (let i = 0; i < dims; i += 1) {
    sum[i] = sum[i]! / norm;
  }
  return sum;
}

/** Strips Markdown chrome into clean single-line reader text for snippets and summaries. */
export function plainWikiExcerpt(markdown: string): string {
  return markdown
    .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, " ")
    .replace(/^[ \t]*(?:```|~~~)[^\n]*$/gmu, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/gu, "$1")
    .replace(/\[\[([^\]]+)\]\]/gu, "$1")
    .replace(/<[^>]+>/gu, " ")
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gmu, " ")
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d{1,3}[.)])[ \t]+/gmu, "")
    .replace(/(\*\*|__|~~|\*)/gu, "")
    .replace(/\|/gu, " ")
    .replace(/`/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Builds a bounded reader snippet centered around query terms when present. */
export function buildWikiSnippet(
  content: string,
  query: string,
  maxChars = WIKI_SNIPPET_MAX_CHARS,
): string {
  const plain = plainWikiExcerpt(content);
  if (!plain) return "";
  if (plain.length <= maxChars) return plain;

  const lower = plain.toLowerCase();
  const needle = query.trim().toLowerCase();
  let matchIndex = needle ? lower.indexOf(needle) : -1;
  let matchLen = needle.length;
  if (matchIndex < 0) {
    const terms = tokenizeSearchText(query).filter((term) => term.length >= 2);
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx >= 0) {
        matchIndex = idx;
        matchLen = term.length;
        break;
      }
    }
  }
  if (matchIndex < 0) {
    return `${truncateUtf16(plain, maxChars - 1).trimEnd()}…`;
  }
  const radius = Math.max(24, Math.floor((maxChars - matchLen) / 2));
  const start = Math.max(0, matchIndex - radius);
  const end = Math.min(plain.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < plain.length ? "…" : "";
  return `${prefix}${plain.slice(start, end).trim()}${suffix}`;
}

function lexicalQueryTokens(query: string): string[] {
  return [...new Set(tokenizeSearchText(query))]
    .filter((token) => /^[\p{L}\p{N}_]+$/u.test(token))
    .slice(0, 48);
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/gu, (char) => `\\${char}`);
}

function clampUnitScore(score: number): number {
  if (!Number.isFinite(score) || score <= 0) return 0;
  if (score >= 1) return 1;
  return Math.round(score * 1000) / 1000;
}

function normalizeRrfScores(
  candidates: readonly WikiPageCandidate[],
): Map<string, number> {
  let maxScore = 0;
  for (const item of candidates) {
    const combined = item.rrfScore + item.titleBoost;
    if (combined > maxScore) maxScore = combined;
  }
  const out = new Map<string, number>();
  for (const item of candidates) {
    const combined = item.rrfScore + item.titleBoost;
    const base =
      maxScore > 0 ? Math.min(1, 0.35 + 0.65 * (combined / maxScore)) : 0.5;
    out.set(item.pageKey, clampUnitScore(base));
  }
  return out;
}

/**
 * Fuses lexical and semantic chunk candidates to page-level rankings using RRF,
 * preserving per-page match provenance (`hybrid` / `semantic` / `lexical`).
 */
export function fuseWikiPageCandidates(
  lexicalRows: readonly WikiChunkHitRow[],
  vectorRows: readonly WikiChunkHitRow[],
  query: string,
): WikiPageCandidate[] {
  const byPage = new Map<string, WikiPageCandidate>();
  const needle = query.trim().toLowerCase();

  let lexPageRank = 0;
  for (const row of lexicalRows) {
    const key = row.page_key;
    if (!key) continue;
    let entry = byPage.get(key);
    if (!entry) {
      lexPageRank += 1;
      const heading =
        row.heading_path?.filter(Boolean).join(" > ") || undefined;
      const titleLower = row.title.toLowerCase();
      const titleBoost =
        needle && titleLower.includes(needle)
          ? titleLower === needle
            ? 0.012
            : 0.006
          : 0;
      entry = {
        pageKey: key,
        ...(row.document_id ? { documentId: row.document_id } : {}),
        collection: wikiCollectionFromPageKey(key),
        title: row.title,
        ...(heading ? { heading } : {}),
        lexicalRank: lexPageRank,
        lexicalScore: row.score,
        lexicalContent: row.content,
        rrfScore: 1 / (RRF_K + lexPageRank),
        titleBoost,
      };
      byPage.set(key, entry);
    }
  }

  let vecPageRank = 0;
  const seenVectorPages = new Set<string>();
  for (const row of vectorRows) {
    const key = row.page_key;
    if (!key || seenVectorPages.has(key)) continue;
    // Drop pure-noise orthogonal vector hits unless lexical also matched the page.
    if (row.score < VECTOR_SEARCH_MIN_SIMILARITY && !byPage.has(key)) continue;
    seenVectorPages.add(key);
    vecPageRank += 1;
    const existing = byPage.get(key);
    const heading = row.heading_path?.filter(Boolean).join(" > ") || undefined;
    if (existing) {
      existing.vectorRank = vecPageRank;
      existing.vectorScore = row.score;
      existing.vectorContent = row.content;
      existing.rrfScore += 1 / (RRF_K + vecPageRank);
      if (!existing.heading && heading) existing.heading = heading;
    } else {
      byPage.set(key, {
        pageKey: key,
        ...(row.document_id ? { documentId: row.document_id } : {}),
        collection: wikiCollectionFromPageKey(key),
        title: row.title,
        ...(heading ? { heading } : {}),
        vectorRank: vecPageRank,
        vectorScore: row.score,
        vectorContent: row.content,
        rrfScore: 1 / (RRF_K + vecPageRank),
        titleBoost: 0,
      });
    }
  }

  return [...byPage.values()].sort(
    (left, right) =>
      right.rrfScore + right.titleBoost - (left.rrfScore + left.titleBoost) ||
      left.pageKey.localeCompare(right.pageKey),
  );
}

/**
 * Searches published Personal Wiki pages for a Human owner using hybrid
 * lexical (PostgreSQL FTS + title match) + dense semantic vector similarity
 * (oMLX Qwen3-Embedding + pgvector halfvec) + optional local oMLX reranking.
 * Degrades seamlessly to pure lexical search whenever oMLX or pgvector is
 * unavailable.
 */
export async function searchPersonalWiki(
  input: PersonalWikiSearchRequest,
  deps: WikiSemanticSearchDependencies = {},
): Promise<PersonalWikiSearchResponse> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const query = input.query.trim();
  if (!query) {
    return { mode: "lexical", reranked: false, latency_ms: 0, items: [] };
  }
  const sql = deps.sql ?? memoryDatabase();
  const loadSubjects = deps.loadSubjects ?? loadWikiGraphSubjectsForActor;
  const localRetrieval = deps.localRetrieval;
  const limit = Math.max(
    1,
    Math.min(
      MAX_WIKI_SEARCH_LIMIT,
      Math.trunc(input.limit ?? DEFAULT_WIKI_SEARCH_LIMIT),
    ),
  );
  const collectionPrefix = input.collection
    ? `${input.collection.trim().toLowerCase()}/%`
    : null;

  const subjects = await loadSubjects(input.owner_actor_id);
  const subject = subjects.find(
    (candidate) => candidate.tenantId === input.tenant_id,
  );
  if (!subject) {
    return {
      mode: "lexical",
      reranked: false,
      latency_ms: Math.max(0, Math.round(now() - startedAt)),
      items: [],
    };
  }
  const agentId = subject.agentManagementId;
  const tokens = lexicalQueryTokens(query);

  const lexicalPromise = queryLexicalWikiChunks(sql, {
    tenantId: input.tenant_id,
    ownerId: input.owner_actor_id,
    agentId,
    query,
    tokens,
    collectionPrefix,
  });

  const vectorPromise =
    localRetrieval?.embeddingEnabled && !localRetrieval.isCircuitOpen()
      ? queryVectorWikiChunks(sql, localRetrieval, {
          tenantId: input.tenant_id,
          ownerId: input.owner_actor_id,
          agentId,
          query,
          collectionPrefix,
        })
      : Promise.resolve<WikiChunkHitRow[]>([]);

  const [lexicalRows, vectorRows] = await Promise.all([
    lexicalPromise,
    vectorPromise,
  ]);

  const fused = fuseWikiPageCandidates(lexicalRows, vectorRows, query);
  const baseScores = normalizeRrfScores(fused);

  let ordered = fused;
  let reranked = false;
  const rerankScores = new Map<string, number>();

  if (
    localRetrieval?.rerankEnabled &&
    !localRetrieval.isCircuitOpen() &&
    fused.length > 1
  ) {
    const poolSize = Math.min(
      fused.length,
      Math.min(
        localRetrieval.rerankCandidateLimit,
        DEFAULT_WIKI_RERANK_CANDIDATE_LIMIT,
      ),
    );
    const pool = fused.slice(0, poolSize);
    const passages = pool.map((candidate) => {
      const rawContent =
        candidate.vectorContent ?? candidate.lexicalContent ?? "";
      const body = truncateUtf16(
        plainWikiExcerpt(rawContent),
        WIKI_RERANK_PASSAGE_MAX_CHARS,
      );
      return candidate.heading
        ? `${candidate.title}\n${candidate.heading}\n${body}`
        : `${candidate.title}\n${body}`;
    });
    const rerankResult = await localRetrieval.rerank(
      query,
      passages,
      Math.min(limit, poolSize),
      {
        timeoutMs: DEFAULT_WIKI_INTERACTIVE_TIMEOUT_MS,
        priority: "interactive",
      },
    );
    if (rerankResult && rerankResult.length > 0) {
      reranked = true;
      const picked: WikiPageCandidate[] = [];
      const used = new Set<number>();
      for (const item of rerankResult) {
        const candidate = pool[item.index];
        if (!candidate || used.has(item.index)) continue;
        used.add(item.index);
        picked.push(candidate);
        rerankScores.set(candidate.pageKey, clampUnitScore(item.score));
      }
      for (let i = 0; i < fused.length; i += 1) {
        if (i < poolSize && used.has(i)) continue;
        picked.push(fused[i]!);
      }
      ordered = picked;
    }
  }

  const vectorContributed = vectorRows.some(
    (row) =>
      row.score >= VECTOR_SEARCH_MIN_SIMILARITY ||
      fused.some(
        (c) => c.pageKey === row.page_key && c.vectorRank !== undefined,
      ),
  );
  const mode: PersonalWikiSearchResponse["mode"] =
    vectorContributed || reranked ? "hybrid" : "lexical";

  const items: PersonalWikiSearchHit[] = ordered
    .slice(0, limit)
    .map((candidate) => {
      const matchSource: PersonalWikiSearchHit["match_source"] =
        candidate.lexicalRank !== undefined &&
        candidate.vectorRank !== undefined
          ? "hybrid"
          : candidate.vectorRank !== undefined
            ? "semantic"
            : "lexical";
      const snippetSource =
        matchSource === "semantic"
          ? (candidate.vectorContent ?? candidate.lexicalContent ?? "")
          : (candidate.lexicalContent ?? candidate.vectorContent ?? "");
      const score =
        rerankScores.get(candidate.pageKey) ??
        baseScores.get(candidate.pageKey) ??
        0.5;
      return {
        page_key: candidate.pageKey,
        ...(candidate.documentId ? { document_id: candidate.documentId } : {}),
        collection: candidate.collection,
        title: candidate.title,
        snippet: buildWikiSnippet(snippetSource, query),
        ...(candidate.heading
          ? { heading: truncateUtf16(candidate.heading, 256) }
          : {}),
        score: clampUnitScore(score),
        match_source: matchSource,
      };
    });

  return {
    mode,
    reranked,
    latency_ms: Math.max(0, Math.round(now() - startedAt)),
    items,
  };
}

/**
 * Recommends Top-K implicit related published Wiki pages for a target Wiki
 * page (addressed by `document_id` and/or `page_key`). Uses stored chunk
 * embeddings in `memory_chunk_embeddings` first (zero oMLX query-time load)
 * and degrades seamlessly to PostgreSQL FTS lexical overlap when embeddings
 * or pgvector are unavailable.
 */
export async function getRelatedPersonalWikiPages(
  input: PersonalWikiRelatedRequest,
  deps: WikiSemanticSearchDependencies = {},
): Promise<PersonalWikiRelatedResponse> {
  const sql = deps.sql ?? memoryDatabase();
  const loadSubjects = deps.loadSubjects ?? loadWikiGraphSubjectsForActor;
  const localRetrieval = deps.localRetrieval;
  const limit = Math.max(
    1,
    Math.min(
      MAX_WIKI_RELATED_LIMIT,
      Math.trunc(input.limit ?? DEFAULT_WIKI_RELATED_LIMIT),
    ),
  );

  const subjects = await loadSubjects(input.owner_actor_id);
  const subject = subjects.find(
    (candidate) => candidate.tenantId === input.tenant_id,
  );
  if (!subject) {
    return { mode: "unavailable", items: [] };
  }
  const agentId = subject.agentManagementId;
  const target = await resolveTargetWikiSource(sql, {
    tenantId: input.tenant_id,
    ownerId: input.owner_actor_id,
    agentId,
    documentId: input.document_id,
    pageKey: input.page_key,
  });
  if (!target) {
    return { mode: "unavailable", items: [] };
  }

  const excludedNormalized = new Set<string>([
    normalizeWikiPageKey(target.page_key),
    ...(input.exclude_page_keys ?? []).map(normalizeWikiPageKey),
  ]);

  const preferredModel =
    localRetrieval?.embeddingModel ?? DEFAULT_LOCAL_EMBEDDING_MODEL;

  const semanticItems = await querySemanticRelatedPages(sql, {
    tenantId: input.tenant_id,
    ownerId: input.owner_actor_id,
    agentId,
    targetSourceId: target.source_id,
    preferredModel,
    excludedNormalized,
    limit,
  });
  if (semanticItems !== null) {
    return {
      mode: "semantic",
      source_page_key: target.page_key,
      items: semanticItems,
    };
  }

  const lexicalItems = await queryLexicalRelatedPages(sql, {
    tenantId: input.tenant_id,
    ownerId: input.owner_actor_id,
    agentId,
    targetSourceId: target.source_id,
    targetTitle: target.title,
    excludedNormalized,
    limit,
  });
  return {
    mode: "lexical",
    source_page_key: target.page_key,
    items: lexicalItems,
  };
}

async function queryLexicalWikiChunks(
  sql: postgres.Sql,
  input: {
    tenantId: string;
    ownerId: string;
    agentId: string;
    query: string;
    tokens: string[];
    collectionPrefix: string | null;
  },
): Promise<WikiChunkHitRow[]> {
  const likePattern = `%${escapeLikePattern(input.query)}%`;
  const tsQuery = input.tokens.length > 0 ? input.tokens.join(" | ") : null;

  if (tsQuery) {
    const ftsRows = await sql<WikiChunkHitRow[]>`
      SELECT
        source.metadata->>'page_key' AS page_key,
        source.metadata->>'document_id' AS document_id,
        source.title,
        chunk.heading_path,
        chunk.content,
        ts_rank_cd(chunk.search_tsv, to_tsquery('simple', ${tsQuery}))::float8 AS score
      FROM memory_index.chunks chunk
      JOIN memory_index.sources source
        ON source.id = chunk.source_id
        AND source.active_sha256 = chunk.source_sha256
      WHERE chunk.tenant_id = ${input.tenantId}
        AND chunk.owner_id = ${input.ownerId}
        AND chunk.agent_id = ${input.agentId}
        AND source.origin_kind = 'wiki'
        AND source.state = 'active'
        AND source.metadata->>'page_key' IS NOT NULL
        AND (${input.collectionPrefix}::text IS NULL OR lower(source.metadata->>'page_key') LIKE ${input.collectionPrefix})
        AND (
          chunk.search_tsv @@ to_tsquery('simple', ${tsQuery})
          OR source.title ILIKE ${likePattern} ESCAPE '\'
        )
      ORDER BY score DESC, chunk.id
      LIMIT ${WIKI_CHUNK_CANDIDATE_LIMIT}
    `;
    if (ftsRows.length > 0) return ftsRows;
  }

  return sql<WikiChunkHitRow[]>`
    SELECT
      source.metadata->>'page_key' AS page_key,
      source.metadata->>'document_id' AS document_id,
      source.title,
      chunk.heading_path,
      chunk.content,
      CASE
        WHEN source.title ILIKE ${likePattern} ESCAPE '\' THEN 1.0::float8
        ELSE 0.5::float8
      END AS score
    FROM memory_index.chunks chunk
    JOIN memory_index.sources source
      ON source.id = chunk.source_id
      AND source.active_sha256 = chunk.source_sha256
    WHERE chunk.tenant_id = ${input.tenantId}
      AND chunk.owner_id = ${input.ownerId}
      AND chunk.agent_id = ${input.agentId}
      AND source.origin_kind = 'wiki'
      AND source.state = 'active'
      AND source.metadata->>'page_key' IS NOT NULL
      AND (${input.collectionPrefix}::text IS NULL OR lower(source.metadata->>'page_key') LIKE ${input.collectionPrefix})
      AND (
        source.title ILIKE ${likePattern} ESCAPE '\'
        OR chunk.content ILIKE ${likePattern} ESCAPE '\'
      )
    ORDER BY score DESC, chunk.chunk_no ASC, chunk.id
    LIMIT ${WIKI_CHUNK_CANDIDATE_LIMIT}
  `;
}

async function queryVectorWikiChunks(
  sql: postgres.Sql,
  localRetrieval: LocalRetrievalClient,
  input: {
    tenantId: string;
    ownerId: string;
    agentId: string;
    query: string;
    collectionPrefix: string | null;
  },
): Promise<WikiChunkHitRow[]> {
  const queryVector = await localRetrieval.embedQuery(input.query, {
    timeoutMs: DEFAULT_WIKI_INTERACTIVE_TIMEOUT_MS,
    priority: "interactive",
  });
  if (!queryVector) return [];
  try {
    const literal = formatHalfvecLiteral(queryVector);
    return await sql<WikiChunkHitRow[]>`
      SELECT
        source.metadata->>'page_key' AS page_key,
        source.metadata->>'document_id' AS document_id,
        source.title,
        chunk.heading_path,
        chunk.content,
        (1.0 - (emb.embedding <=> ${literal}::halfvec(1024)))::float8 AS score
      FROM memory_index.memory_chunk_embeddings emb
      JOIN memory_index.chunks chunk
        ON chunk.source_id = emb.source_id
        AND chunk.id = emb.chunk_id
      JOIN memory_index.sources source
        ON source.id = chunk.source_id
        AND source.active_sha256 = chunk.source_sha256
      WHERE emb.tenant_id = ${input.tenantId}
        AND emb.owner_id = ${input.ownerId}
        AND emb.agent_id = ${input.agentId}
        AND emb.model_id = ${localRetrieval.embeddingModel}
        AND emb.content_sha256 = chunk.content_sha256
        AND source.origin_kind = 'wiki'
        AND source.state = 'active'
        AND source.metadata->>'page_key' IS NOT NULL
        AND (${input.collectionPrefix}::text IS NULL OR lower(source.metadata->>'page_key') LIKE ${input.collectionPrefix})
      ORDER BY emb.embedding <=> ${literal}::halfvec(1024) ASC, chunk.id
      LIMIT ${WIKI_CHUNK_CANDIDATE_LIMIT}
    `;
  } catch (error) {
    memoryLogger().log("warn", "memory.wiki_vector_search_degraded", { error });
    return [];
  }
}

async function resolveTargetWikiSource(
  sql: postgres.Sql,
  input: {
    tenantId: string;
    ownerId: string;
    agentId: string;
    documentId?: string;
    pageKey?: string;
  },
): Promise<{ source_id: string; page_key: string; title: string } | undefined> {
  const rawKey = input.pageKey?.trim().replace(/^\/+/u, "");
  const normalizedKey = rawKey ? normalizeWikiPageKey(rawKey) : undefined;
  const mdKey = normalizedKey ? `${normalizedKey}.md` : undefined;
  const [row] = await sql<
    { source_id: string; page_key: string; title: string }[]
  >`
    SELECT
      source.id AS source_id,
      source.metadata->>'page_key' AS page_key,
      source.title
    FROM memory_index.sources source
    WHERE source.tenant_id = ${input.tenantId}
      AND source.owner_id = ${input.ownerId}
      AND source.agent_id = ${input.agentId}
      AND source.origin_kind = 'wiki'
      AND source.state = 'active'
      AND source.active_sha256 IS NOT NULL
      AND (
        (${input.documentId ?? null}::text IS NOT NULL AND source.metadata->>'document_id' = ${input.documentId ?? null})
        OR (${rawKey ?? null}::text IS NOT NULL AND (
          lower(source.metadata->>'page_key') = ${rawKey?.toLowerCase() ?? null}
          OR lower(source.metadata->>'page_key') = ${mdKey ?? null}
        ))
      )
    ORDER BY
      CASE WHEN ${input.documentId ?? null}::text IS NOT NULL AND source.metadata->>'document_id' = ${input.documentId ?? null} THEN 0 ELSE 1 END,
      source.updated_at DESC
    LIMIT 1
  `;
  return row?.page_key ? row : undefined;
}

async function querySemanticRelatedPages(
  sql: postgres.Sql,
  input: {
    tenantId: string;
    ownerId: string;
    agentId: string;
    targetSourceId: string;
    preferredModel: string;
    excludedNormalized: ReadonlySet<string>;
    limit: number;
  },
): Promise<PersonalWikiRelatedPage[] | null> {
  try {
    const targetVectors = await sql<
      { model_id: string; embedding_text: string }[]
    >`
      SELECT emb.model_id, emb.embedding::text AS embedding_text
      FROM memory_index.memory_chunk_embeddings emb
      JOIN memory_index.chunks chunk
        ON chunk.source_id = emb.source_id
        AND chunk.id = emb.chunk_id
      JOIN memory_index.sources source
        ON source.id = chunk.source_id
        AND source.active_sha256 = chunk.source_sha256
      WHERE emb.source_id = ${input.targetSourceId}
        AND emb.tenant_id = ${input.tenantId}
        AND emb.owner_id = ${input.ownerId}
        AND emb.agent_id = ${input.agentId}
        AND emb.content_sha256 = chunk.content_sha256
      ORDER BY
        CASE WHEN emb.model_id = ${input.preferredModel} THEN 0 ELSE 1 END,
        chunk.chunk_no ASC
      LIMIT ${TARGET_PAGE_EMBEDDING_SAMPLE_LIMIT}
    `;
    if (targetVectors.length === 0) return null;

    const activeModel = targetVectors[0]!.model_id;
    const parsedVectors: number[][] = [];
    for (const row of targetVectors) {
      if (row.model_id !== activeModel) continue;
      const parsed = parseHalfvecVector(row.embedding_text);
      if (parsed) parsedVectors.push(parsed);
    }
    const centroid = averageNormalizedVectors(parsedVectors);
    if (!centroid) return null;

    const literal = formatHalfvecLiteral(centroid);
    const candidateLimit = Math.max(input.limit * 8, 40);
    const rows = await sql<WikiChunkHitRow[]>`
      SELECT
        source.metadata->>'page_key' AS page_key,
        source.metadata->>'document_id' AS document_id,
        source.title,
        chunk.heading_path,
        chunk.content,
        (1.0 - (emb.embedding <=> ${literal}::halfvec(1024)))::float8 AS score
      FROM memory_index.memory_chunk_embeddings emb
      JOIN memory_index.chunks chunk
        ON chunk.source_id = emb.source_id
        AND chunk.id = emb.chunk_id
      JOIN memory_index.sources source
        ON source.id = chunk.source_id
        AND source.active_sha256 = chunk.source_sha256
      WHERE emb.tenant_id = ${input.tenantId}
        AND emb.owner_id = ${input.ownerId}
        AND emb.agent_id = ${input.agentId}
        AND emb.model_id = ${activeModel}
        AND emb.content_sha256 = chunk.content_sha256
        AND source.id <> ${input.targetSourceId}
        AND source.origin_kind = 'wiki'
        AND source.state = 'active'
        AND source.metadata->>'page_key' IS NOT NULL
      ORDER BY emb.embedding <=> ${literal}::halfvec(1024) ASC, chunk.id
      LIMIT ${candidateLimit}
    `;

    const seen = new Set<string>();
    const results: PersonalWikiRelatedPage[] = [];
    for (const row of rows) {
      if (!row.page_key) continue;
      const norm = normalizeWikiPageKey(row.page_key);
      if (input.excludedNormalized.has(norm) || seen.has(norm)) continue;
      if (row.score < RELATED_SEMANTIC_MIN_SIMILARITY) continue;
      seen.add(norm);
      const heading = row.heading_path?.filter(Boolean).at(-1);
      const excerpt = buildWikiSnippet(row.content, "", 180);
      const summary =
        heading &&
        excerpt &&
        !excerpt.toLowerCase().startsWith(heading.toLowerCase())
          ? truncateUtf16(`${heading}: ${excerpt}`, 220)
          : excerpt || row.title;
      results.push({
        page_key: row.page_key,
        ...(row.document_id ? { document_id: row.document_id } : {}),
        collection: wikiCollectionFromPageKey(row.page_key),
        title: row.title,
        summary,
        similarity: clampUnitScore(row.score),
        match_mode: "semantic",
      });
      if (results.length >= input.limit) break;
    }
    return results;
  } catch (error) {
    memoryLogger().log("warn", "memory.wiki_related_semantic_degraded", {
      error,
    });
    return null;
  }
}

async function queryLexicalRelatedPages(
  sql: postgres.Sql,
  input: {
    tenantId: string;
    ownerId: string;
    agentId: string;
    targetSourceId: string;
    targetTitle: string;
    excludedNormalized: ReadonlySet<string>;
    limit: number;
  },
): Promise<PersonalWikiRelatedPage[]> {
  const leadChunks = await sql<{ content: string }[]>`
    SELECT chunk.content
    FROM memory_index.chunks chunk
    JOIN memory_index.sources source
      ON source.id = chunk.source_id
      AND source.active_sha256 = chunk.source_sha256
    WHERE chunk.source_id = ${input.targetSourceId}
    ORDER BY chunk.chunk_no ASC
    LIMIT 2
  `;
  const seedText = [
    input.targetTitle,
    ...leadChunks.map((row) => plainWikiExcerpt(row.content).slice(0, 600)),
  ].join(" ");
  const tokens = lexicalQueryTokens(seedText)
    .filter((token) => token.length >= 2)
    .slice(0, 14);
  if (tokens.length === 0) return [];

  const tsQuery = tokens.join(" | ");
  const rows = await sql<WikiChunkHitRow[]>`
    SELECT
      source.metadata->>'page_key' AS page_key,
      source.metadata->>'document_id' AS document_id,
      source.title,
      chunk.heading_path,
      chunk.content,
      ts_rank_cd(chunk.search_tsv, to_tsquery('simple', ${tsQuery}))::float8 AS score
    FROM memory_index.chunks chunk
    JOIN memory_index.sources source
      ON source.id = chunk.source_id
      AND source.active_sha256 = chunk.source_sha256
    WHERE chunk.tenant_id = ${input.tenantId}
      AND chunk.owner_id = ${input.ownerId}
      AND chunk.agent_id = ${input.agentId}
      AND source.id <> ${input.targetSourceId}
      AND source.origin_kind = 'wiki'
      AND source.state = 'active'
      AND source.metadata->>'page_key' IS NOT NULL
      AND chunk.search_tsv @@ to_tsquery('simple', ${tsQuery})
    ORDER BY score DESC, chunk.id
    LIMIT ${Math.max(input.limit * 8, 40)}
  `;

  let maxScore = 0;
  for (const row of rows) {
    if (row.score > maxScore) maxScore = row.score;
  }
  const seen = new Set<string>();
  const results: PersonalWikiRelatedPage[] = [];
  for (const row of rows) {
    if (!row.page_key) continue;
    const norm = normalizeWikiPageKey(row.page_key);
    if (input.excludedNormalized.has(norm) || seen.has(norm)) continue;
    seen.add(norm);
    const normalizedScore =
      maxScore > 0 ? Math.min(0.95, 0.35 + 0.55 * (row.score / maxScore)) : 0.4;
    results.push({
      page_key: row.page_key,
      ...(row.document_id ? { document_id: row.document_id } : {}),
      collection: wikiCollectionFromPageKey(row.page_key),
      title: row.title,
      summary:
        buildWikiSnippet(row.content, input.targetTitle, 180) || row.title,
      similarity: clampUnitScore(normalizedScore),
      match_mode: "lexical",
    });
    if (results.length >= input.limit) break;
  }
  return results;
}
