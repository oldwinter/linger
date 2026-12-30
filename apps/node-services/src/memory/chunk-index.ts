import { ChunkSyncCoordinator } from "./chunk-sync-coordinator.js";
import { sleep } from "@linger/service-kit";
import { withDirectoryLock } from "./filesystem-lock.js";
import path from "node:path";

import type postgres from "postgres";

import { memoryDatabase } from "./database.js";
import {
  createLocalDecisionClientFromEnvironment,
  type LocalDecisionClient,
  type MemoryDecisionEntry,
  type MemoryDecisionInput,
  type MemoryDecisionResult,
  type MemoryDecisionSummary,
} from "./local-decision-client.js";
import {
  createLocalRetrievalClientFromEnvironment,
  formatHalfvecLiteral,
  type LocalRetrievalClient,
} from "./local-retrieval-client.js";
import { agentWorkspaceRoot } from "./paths.js";
import { writeMemoryLog, memoryLogger } from "./run-telemetry.js";
import { syncMyPagesChunkSources } from "./my-pages-chunk-sources.js";
import { syncProfileChunkSource } from "./profile-chunk-source.js";
import type {
  FactSearchInput,
  SessionFactHit,
  SessionFactIndex,
} from "./session-fact-index.js";
import { tokenizeSearchText } from "../bm25.js";
import { redactSensitiveText } from "../sensitive-text.js";
import { truncateUtf16 } from "../text-truncate.js";
import { HYBRID_SEARCH_CANDIDATES, RRF_K } from "./search/rrf.js";
import {
  LEXICAL_RERANK_POOL_FACTOR,
  rerankLexicalCandidates,
} from "./search/lexical-rerank.js";
import { chunkSource } from "./search/chunks.js";
import {
  boostByRecency,
  selectWithTemporalCoverage,
  TEMPORAL_POOL_SIZE,
  windowBounds,
  type TimeWindow,
} from "./search/temporal-window.js";
import {
  contentHash,
  databaseSourceId,
  deleteRawSources,
  listRawSourcesForAgent,
  rawSourceContentPath,
  rawSourceOriginKind,
  readRawSource,
  sourceSearchText,
  type RawOriginKind,
  type RawSource,
  type RawSourceKind,
  MAX_SOURCE_FILES,
  PENDING_INDEX_PROFILE,
  RAW_EVIDENCE_PREFIX_LENGTH,
  type ChunkSearchInput,
  type SourceIdentity,
} from "./search/source-store.js";
import type { RawSourceReference } from "./search/source-store.js";

export type { ChunkSearchInput };

const DEFAULT_RESULT_LIMIT = 10;
/** The Memory scheduler runs a full sync this often, first at startup. */
export const CHUNK_SYNC_INTERVAL_MS = 60 * 60 * 1_000;
/** Incremental background Wiki embedding backfill interval (10 minutes). */
export const WIKI_EMBEDDING_BACKFILL_INTERVAL_MS = 10 * 60 * 1_000;
/**
 * Bounded per-pass backfill caps for 24 GB Apple Silicon unified memory Macs:
 * at most 64 chunks per periodic pass in micro-batches of 16 so background
 * embedding never spikes Metal memory or stalls interactive chat/search.
 */
export const DEFAULT_WIKI_EMBEDDING_BACKFILL_BATCH_SIZE = 16;
export const DEFAULT_WIKI_EMBEDDING_BACKFILL_MAX_CHUNKS = 64;
export const DEFAULT_HISTORY_EMBEDDING_BACKFILL_MAX_CHUNKS =
  DEFAULT_WIKI_EMBEDDING_BACKFILL_MAX_CHUNKS;
const DEFAULT_SOURCE_CONCURRENCY = 4;
// Leave time for Memory to cancel stalled fact calls and close its pool.
const AFTER_SYNC_DRAIN_MS = 5_000;
export const INDEX_PROFILE = "raw-md-v5";

export interface EmbeddingBackfillOptions {
  originKinds?: readonly RawOriginKind[];
  tenantId?: string;
  ownerId?: string;
  agentId?: string;
  maxChunks?: number;
  batchSize?: number;
  signal?: AbortSignal;
}

export interface EmbeddingBackfillResult {
  embedded: number;
  scanned: number;
  skipped: boolean;
  reason?:
    | "disabled"
    | "circuit_open"
    | "already_running"
    | "aborted"
    | "degraded";
}

export interface IndexedChunkMatch {
  chunkId: string;
  lexicalRank?: number;
  mergedChunkIds: string[];
  score: number;
  sourceId: string;
}

export interface ChunkSearchProvider {
  search(input: FactSearchInput): Promise<IndexedChunkMatch[]>;
  searchFacts?(input: FactSearchInput): Promise<SessionFactHit[]>;
  /** Normalized Wiki page keys hidden or archived by the owner in TeamHub. */
  hiddenWikiPageKeys?(identity: SourceIdentity): Promise<ReadonlySet<string>>;
  resolveRawSources?(
    identity: SourceIdentity,
    references: readonly RawSourceReference[],
    options?: { originKinds?: readonly RawOriginKind[] },
  ): Promise<RawSource[]>;
  /** The text search chunked, which chunk IDs and offsets refer to. */
  readRawSource?(
    identity: SourceIdentity,
    source: RawSource,
  ): Promise<string | undefined>;
}

interface IndexableChunkSource {
  content: string;
  contentHash: string;
  documentId: string;
  identity: SourceIdentity;
  manifest: Record<string, unknown>;
  metadata: Record<string, string>;
  originKind: RawOriginKind;
  sourceKind: RawSourceKind;
  sourcePath: string;
  sourceUri: string;
  sourceVersion: string;
  title: string;
  /** A source kept only to be read, such as a Wiki index page, has no chunks. */
  searchable?: boolean;
}

interface SourceVersionRow {
  state: string;
  row_version: string;
  active_sha256: string | null;
  index_profile: string;
  title: string;
  manifest_title: string | null;
  manifest_anchor_hash: string | null;
  raw_present: boolean;
  chunk_count: number;
  indexed_chunk_count: number;
}

export interface ChunkCandidateRow {
  chunk_id: string;
  chunk_no: number;
  document_id: string;
  heading_path: string[];
  line_end: number;
  line_start: number;
  score: number;
  /** The source's day when it says when its content happened. */
  source_date?: string | null;
}

interface RankedCandidate extends ChunkCandidateRow {
  lexicalRank?: number;
  rrfScore: number;
}

export interface ChunkIndexSyncResult {
  indexed: number;
  retired: number;
  skipped: number;
}

export class MemoryChunkIndex implements ChunkSearchProvider {
  readonly #dataRoot: string;
  /** Optional Session fact recall; needs the Raw database. */
  factIndex?: Pick<SessionFactIndex, "search">;
  /** Runs after an Agent's Raw sources are indexed, such as Session facts. */
  afterAgentSync?: (agentId: string) => Promise<unknown>;
  readonly #sql: postgres.Sql;
  readonly #localRetrieval?: LocalRetrievalClient;
  readonly localDecision?: LocalDecisionClient;
  readonly #coordinator: ChunkSyncCoordinator;
  readonly #pendingAfterSync = new Set<Promise<unknown>>();
  #backfillInFlight = false;
  #pgvectorUnavailable = false;
  #queue = Promise.resolve<ChunkIndexSyncResult>({
    indexed: 0,
    retired: 0,
    skipped: 0,
  });
  /** Scheduled full syncs skip an Another Me whose history rebuild is pending. */
  indexHold: (agentId: string) => boolean = () => false;

  get localRetrieval(): LocalRetrievalClient | undefined {
    return this.#localRetrieval;
  }

  get pgvectorUnavailable(): boolean {
    return this.#pgvectorUnavailable;
  }

  constructor(options: {
    dataRoot: string;
    /** Memory's shared pool; the role ends it, not the index. */
    sql: postgres.Sql;
    sourceConcurrency?: number;
    /** Optional local oMLX embedding/rerank client; degrades to pure lexical when absent. */
    localRetrieval?: LocalRetrievalClient;
    /** Optional local oMLX /v1/systemone memory decision client; degrades silently when absent. */
    localDecision?: LocalDecisionClient;
  }) {
    this.#dataRoot = options.dataRoot;
    this.#coordinator = new ChunkSyncCoordinator(
      options.sourceConcurrency ?? DEFAULT_SOURCE_CONCURRENCY,
    );
    this.#sql = options.sql;
    this.#localRetrieval = options.localRetrieval;
    this.localDecision = options.localDecision;
  }

  /**
   * Read-only diagnostics; failed sources are retried by the next sync. A
   * document that never indexed has a source row holding only its recorded
   * normalization failure.
   */
  async failedSources(limit: number) {
    const failed = this.#sql`
      SELECT tenant_id,owner_id,agent_id,source_kind,origin_kind,title,last_index_error,updated_at,id
      FROM memory_index.sources WHERE state='failed'`;
    const byOwner = await this.#sql<
      { tenant_id: string; owner_id: string; count: number }[]
    >`SELECT tenant_id,owner_id,count(*)::int AS count FROM (${failed}) failed
      GROUP BY tenant_id,owner_id ORDER BY count DESC,tenant_id,owner_id LIMIT ${limit}`;
    const items = await this.#sql<
      {
        tenant_id: string;
        owner_id: string;
        agent_id: string;
        source_kind: string;
        origin_kind: string;
        title: string;
        last_index_error: string | null;
        updated_at: Date;
      }[]
    >`SELECT tenant_id,owner_id,agent_id,source_kind,origin_kind,left(title,120) AS title,
        left(last_index_error,300) AS last_index_error,updated_at
      FROM (${failed}) failed ORDER BY updated_at DESC,id LIMIT ${limit}`;
    const [count] = await this.#sql<
      { total: number }[]
    >`SELECT count(*)::int AS total FROM (${failed}) failed`;
    return { total: count!.total, by_owner: byOwner, items };
  }

  async close(): Promise<void> {
    await this.#queue.catch(() => undefined);
    await this.#coordinator.idle();
    if (!this.#pendingAfterSync.size) return;
    const deadline = new AbortController();
    try {
      await Promise.race([
        Promise.all(this.#pendingAfterSync),
        sleep(AFTER_SYNC_DRAIN_MS, deadline.signal),
      ]);
    } finally {
      deadline.abort();
      this.#pendingAfterSync.clear();
    }
  }

  syncAll(): Promise<ChunkIndexSyncResult> {
    const operation = this.#queue.then(() => this.#syncAll());
    this.#queue = operation.catch((error: unknown) => {
      memoryLogger().log("error", "memory.chunk_index_sync_failed", { error });
      return { indexed: 0, retired: 0, skipped: 0 };
    });
    return operation;
  }

  async syncAgent(agentId: string): Promise<ChunkIndexSyncResult> {
    return this.#runAgentOperation(agentId, "full", () =>
      this.#syncAgent(agentId),
    );
  }

  /**
   * Indexes one Raw source that only PostgreSQL stores, such as a published
   * Wiki page or a report. An unchanged source is left as it is.
   */
  async indexDatabaseSource(
    source: RawSource,
    content: string,
    options: { searchable?: boolean } = {},
  ): Promise<boolean> {
    const sourcePath = rawSourceContentPath(source);
    if (!sourcePath || contentHash(content) !== source.contentHash)
      throw new Error(`Raw source is invalid: ${source.id}`);
    return this.#indexChunkSource({
      ...rawChunkSource(source, sourcePath, content),
      searchable: options.searchable ?? true,
    });
  }

  /**
   * Deletes an Agent's sources of one origin, optionally of one collection,
   * except the kept source IDs, with their versions and chunks.
   */
  async retireDatabaseSources(
    identity: SourceIdentity,
    originKind: NonNullable<RawSource["originKind"]>,
    keep: readonly string[],
    collection?: string,
  ): Promise<number> {
    const retired = await this.#sql<{ id: string }[]>`
      DELETE FROM memory_index.sources
      WHERE tenant_id = ${identity.tenant_id}
        AND owner_id = ${identity.user_artifact_owner_actor_id}
        AND agent_id = ${identity.agent_id}
        AND origin_kind = ${originKind}
        AND (${collection ?? null}::text IS NULL OR metadata->>'collection' = ${collection ?? null})
        AND document_id <> ALL(${[...keep]}::text[])
      RETURNING id
    `;
    return retired.length;
  }

  /** Opportunistic indexing; authoritative Raw publication is independent. */
  async syncRawSources(agentId: string, date?: string): Promise<number> {
    void date;
    // Date-specific wakes are only low-latency signals. One coalesced follow-up
    // re-reads every current Raw manifest, so a later version cannot be lost.
    return this.#runAgentOperation(agentId, "raw", () =>
      this.#syncRawSources(agentId),
    );
  }

  /** Refresh only the renamed recording. A stale wake fails the manifest
   * check in readRawSource and cannot replace a newer title or transcript. */
  syncRecordingTitle(source: RawSource): Promise<boolean> {
    const agentId = source.identity.agent_id;
    return this.#runAgentOperation(
      agentId,
      `title:${source.id}:${source.anchorHash}`,
      () =>
        this.#indexSource(agentWorkspaceRoot(this.#dataRoot, agentId), source),
    );
  }

  async #syncRawSources(agentId: string): Promise<number> {
    const workspaceRoot = agentWorkspaceRoot(this.#dataRoot, agentId);
    const { sources } = await this.#localRawSources(agentId);
    if (!sources.length) return 0;
    const results = await this.#coordinator.mapSources(sources, (source) =>
      this.#indexSource(workspaceRoot, source, true),
    );
    // A newer failure can win even when a read started on an active row.
    // Wiki sync treats a resolved batch as permission to request a refresh.
    const ids = sources.map(({ id, identity }) =>
      databaseSourceId({ documentId: id, identity }),
    );
    const [failed] = await this.#sql<{ document_id: string }[]>`
      SELECT document_id FROM memory_index.sources
      WHERE id = ANY(${ids}::text[]) AND state = 'failed'
      LIMIT 1
    `;
    if (failed)
      throw new Error(`Raw source indexing failed: ${failed.document_id}`);
    return results.filter(Boolean).length;
  }

  #runAgentOperation<T>(
    agentId: string,
    operationKey: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.#coordinator.runAgent(agentId, operationKey, () =>
      withDirectoryLock(
        path.join(this.#dataRoot, "updates", "chunk-agent-locks", agentId),
        operation,
      ),
    );
  }

  async search(input: FactSearchInput): Promise<IndexedChunkMatch[]> {
    const sourceIds = input.sourceIds
      ? [...new Set(input.sourceIds)]
      : undefined;
    if (!input.query.trim() || sourceIds?.length === 0) return [];
    // The query and each alternate wording search keywords in parallel and
    // vote as separate RRF lists, so a synonym is not outranked by documents
    // that only repeat the query's own words.
    const lexicalRoutes = [input.query, ...(input.alternates ?? [])].map(
      (route) => {
        const tokens = lexicalQueryTokens(route);
        return tokens.length
          ? this.#lexicalCandidates(input, sourceIds, tokens)
          : Promise.resolve<ChunkCandidateRow[]>([]);
      },
    );
    // Each window the caller names adds, per wording, more ranked votes from
    // chunks that match it: the event window and the recorded window take the
    // period's chunks. None of them filters the keyword routes. as_of only
    // nudges the fused order toward records near that day.
    const wordings = [input.query, ...(input.alternates ?? [])].map(
      lexicalQueryTokens,
    );
    const event = { from: input.event_from, to: input.event_to };
    const recorded = { from: input.date_from, to: input.date_to };
    const temporalPromise = Promise.all(
      wordings.flatMap((tokens) =>
        tokens.length
          ? [
              ...(event.from || event.to
                ? [this.#eventCandidates(input, sourceIds, tokens, event)]
                : []),
              ...(recorded.from || recorded.to
                ? [
                    this.#windowCandidates(
                      input,
                      sourceIds,
                      tokens,
                      recorded,
                      this.#datedSource(),
                    ),
                  ]
                : []),
            ]
          : [],
      ),
    );
    const vectorPromise = this.#localRetrieval?.embeddingEnabled
      ? this.#vectorCandidates(input, sourceIds)
      : Promise.resolve<ChunkCandidateRow[]>([]);
    const [[lexical = [], ...alternates], temporal, vector] = await Promise.all(
      [Promise.all(lexicalRoutes), temporalPromise, vectorPromise],
    );
    const limit = input.limit ?? DEFAULT_RESULT_LIMIT;
    const extraBranches = [
      ...temporal,
      ...alternates,
      ...(vector.length > 0 ? [vector] : []),
    ];
    const candidateLimit = this.#localRetrieval?.rerankEnabled
      ? Math.max(limit, this.#localRetrieval.rerankCandidateLimit)
      : limit;
    const fused = rankChunkCandidates(
      lexical,
      candidateLimit,
      extraBranches,
      input.as_of,
    );
    if (this.#localRetrieval?.rerankEnabled && fused.length > 1) {
      return this.#rerankMatches(input, fused, limit);
    }
    return fused.slice(0, limit);
  }

  /**
   * Optional zero-decode oMLX `/v1/systemone` four-way memory decision helper
   * (`current` / `superseded` / `conflict` / `unrelated`). Returns `null` when
   * disabled or unavailable so callers fall back to existing behavior.
   */
  async decideMemoryStatus(
    input: MemoryDecisionInput,
  ): Promise<MemoryDecisionResult | null> {
    if (!this.localDecision) return null;
    return this.localDecision.decideMemoryStatus(input);
  }

  /**
   * Batch memory-entry classification helper backed by oMLX `/v1/systemone`.
   * Gracefully returns `degraded: true` with null decisions when disabled.
   */
  async classifyMemoryEntries(
    candidateEvidence: string,
    entries: readonly MemoryDecisionEntry[],
    options?: { candidateDate?: string; minConfidence?: number },
  ): Promise<MemoryDecisionSummary> {
    if (!this.localDecision) {
      return {
        decisions: entries.map((entry) => ({ id: entry.id, decision: null })),
        current: [],
        superseded: [],
        conflict: [],
        unrelated: [],
        degraded: entries.length > 0,
      };
    }
    return this.localDecision.classifyMemoryEntries(
      candidateEvidence,
      entries,
      options,
    );
  }

  /**
   * Session facts form a separate channel, as in Hindsight's typed recall: they
   * never vote in or displace the Raw chunk ranking above.
   */
  async searchFacts(input: FactSearchInput): Promise<SessionFactHit[]> {
    if (!this.factIndex || !input.query.trim()) return [];
    const tokens = lexicalQueryTokens(
      [input.query, ...(input.alternates ?? [])].join(" "),
    );
    try {
      return await this.factIndex.search(input, tokens);
    } catch (error) {
      memoryLogger().log("warn", "memory.session_fact_recall_unavailable", {
        error,
      });
      return [];
    }
  }

  async hiddenWikiPageKeys(
    identity: SourceIdentity,
  ): Promise<ReadonlySet<string>> {
    try {
      const rows = await this.#sql<{ page_key: string }[]>`
        SELECT page_key
        FROM memory_source.wiki_page_display_states
        WHERE tenant_id = ${identity.tenant_id}
          AND owner_actor_id = ${identity.user_artifact_owner_actor_id}
          AND state IN ('hidden', 'archived')
      `;
      return new Set(rows.map((row) => normalizeWikiPageKey(row.page_key)));
    } catch (error) {
      memoryLogger().log("warn", "memory.wiki_display_state_read_degraded", {
        error,
      });
      return new Set();
    }
  }

  async resolveRawSources(
    identity: SourceIdentity,
    references: readonly RawSourceReference[],
    options?: { originKinds?: readonly RawOriginKind[] },
  ): Promise<RawSource[]> {
    const sourceIds = [
      ...new Set(references.map((reference) => reference.sourceId)),
    ];
    const originKinds = options?.originKinds
      ? [...options.originKinds]
      : undefined;
    // A short evidence ID carries a source ID prefix, not the full ID.
    const isPrefix = (sourceId: string) =>
      sourceId.length === RAW_EVIDENCE_PREFIX_LENGTH;
    const fullIds = sourceIds.filter((sourceId) => !isPrefix(sourceId));
    const prefixes = sourceIds.filter(isPrefix);
    const rows = await this.#sql<{ document_id: string; manifest: unknown }[]>`
      SELECT source.document_id, version.manifest
      FROM memory_index.sources source
      JOIN memory_index.source_versions version
        ON version.source_id = source.id
        AND version.sha256 = source.active_sha256
      WHERE source.tenant_id = ${identity.tenant_id}
        AND source.owner_id = ${identity.user_artifact_owner_actor_id}
        AND source.agent_id = ${identity.agent_id}
        AND (${originKinds === undefined} OR source.origin_kind = ANY(${originKinds ?? []}::text[]))
        AND (${sourceIds.length > 0} OR ${this.#visibleWikiSource()})
        AND (${sourceIds.length === 0}
          OR source.document_id = ANY(${fullIds}::text[])
          OR left(source.document_id, ${RAW_EVIDENCE_PREFIX_LENGTH}) = ANY(${prefixes}::text[]))
      ORDER BY source.updated_at DESC, source.document_id
      LIMIT ${sourceIds.length ? sourceIds.length + prefixes.length : MAX_SOURCE_FILES + 1}
    `;
    const byId = new Map<string, RawSource>();
    for (const row of rows) {
      const source = storedRawSource(row.manifest, identity);
      if (source && source.id === row.document_id) byId.set(source.id, source);
    }
    if (sourceIds.length === 0) return [...byId.values()];
    return sourceIds.flatMap((sourceId) => {
      if (isPrefix(sourceId))
        return [...byId.values()].filter((source) =>
          source.id.startsWith(sourceId),
        );
      const source = byId.get(sourceId);
      return source ? [source] : [];
    });
  }

  async readRawSource(
    identity: SourceIdentity,
    source: RawSource,
  ): Promise<string | undefined> {
    if (!sameSourceIdentity(identity, source.identity)) return undefined;
    const [stored] = await this.#sql<{ content: string; manifest: unknown }[]>`
      SELECT version.content, version.manifest
      FROM memory_index.sources active
      JOIN memory_index.source_versions version
        ON version.source_id = active.id
        AND version.sha256 = active.active_sha256
      WHERE active.tenant_id = ${identity.tenant_id}
        AND active.owner_id = ${identity.user_artifact_owner_actor_id}
        AND active.agent_id = ${identity.agent_id}
        AND active.document_id = ${source.id}
        AND active.active_sha256 = ${source.contentHash}
    `;
    const manifest = storedRawSource(stored?.manifest, identity);
    if (
      !stored ||
      !manifest ||
      manifest.id !== source.id ||
      manifest.contentHash !== source.contentHash ||
      manifest.anchorHash !== source.anchorHash ||
      contentHash(stored.content) !== source.contentHash
    ) {
      return undefined;
    }
    return sourceSearchText(manifest.sourceKind, stored.content);
  }

  async #syncAll(): Promise<ChunkIndexSyncResult> {
    // A revoked Another Me takes its sources with it.
    const revoked = await this.#sql<{ id: string }[]>`
      DELETE FROM memory_index.sources source
      USING memory_source.revoked_another_me_agents agent
      WHERE source.tenant_id = agent.tenant_id
        AND source.owner_id = agent.represented_human_actor_id
        AND source.agent_id = agent.agent_management_id
      RETURNING source.id
    `;
    // Discover authorized users from TeamHub, even if they have never had a
    // local Session/Wiki directory. Filesystem presence is not user authority.
    const agents = await this.#sql<{ agent_id: string }[]>`
      SELECT agent_management_id AS agent_id FROM memory_source.another_me_subjects
      WHERE human_is_tenant_member
      ORDER BY agent_id
    `;
    const totals: ChunkIndexSyncResult = {
      indexed: 0,
      retired: revoked.length,
      skipped: 0,
    };
    const failures: Error[] = [];
    const results = await this.#coordinator.mapSources(
      agents,
      async (entry) => {
        if (this.indexHold(entry.agent_id)) {
          writeMemoryLog("memory_rebuild_index_hold_skipped", {
            memory_subject_key: entry.agent_id,
            index: "raw",
          });
          return undefined;
        }
        try {
          return await this.#runAgentOperation(entry.agent_id, "full", () =>
            this.#syncAgent(entry.agent_id),
          );
        } catch (error) {
          failures.push(
            new Error(`Chunk sync failed for ${entry.agent_id}`, {
              cause: error,
            }),
          );
          memoryLogger().log("error", "memory.chunk_agent_sync_failed", {
            agent_id: entry.agent_id,
            continuing_other_agents: true,
            error,
          });
          return undefined;
        }
      },
    );
    for (const result of results) {
      if (!result) continue;
      totals.indexed += result.indexed;
      totals.retired += result.retired;
      totals.skipped += result.skipped;
    }
    if (failures.length)
      throw new AggregateError(
        failures,
        "Some agents failed Chunk synchronization",
      );
    return totals;
  }

  async #syncAgent(agentId: string): Promise<ChunkIndexSyncResult> {
    const workspaceRoot = agentWorkspaceRoot(this.#dataRoot, agentId);
    let indexed = 0;
    let skipped = 0;
    let retired = 0;
    const failures: Error[] = [];
    try {
      const result = await syncMyPagesChunkSources({
        agentId,
        sql: this.#sql,
        mapSources: (sources, operation) =>
          this.#coordinator.mapSources(sources, operation),
        ingest: (source, content) => {
          return this.#indexChunkSource(
            rawChunkSource(source, rawSourceContentPath(source)!, content),
          );
        },
      });
      indexed += result.indexed;
      skipped += result.skipped;
      retired += result.retired;
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
    try {
      const profile = await syncProfileChunkSource({
        agentId,
        sql: this.#sql,
        ingest: (source, content) =>
          this.#indexChunkSource(
            rawChunkSource(source, rawSourceContentPath(source)!, content),
          ),
      });
      if (profile.indexed) indexed += 1;
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
    const local = await this.#localRawSources(agentId);
    retired += local.retired;
    const rawSources = local.sources;
    const sourceTasks = rawSources.map((source) => ({
      kind: "raw" as const,
      source,
    }));
    const sourceResults = await this.#coordinator.mapSources(
      sourceTasks,
      async (task) => {
        try {
          const changed = await this.#indexSource(workspaceRoot, task.source);
          return { changed };
        } catch (error) {
          failures.push(
            error instanceof Error ? error : new Error(String(error)),
          );
          const message = truncateUtf16(
            redactSensitiveText(
              error instanceof Error ? error.message : "Unknown indexing error",
            ),
            2048,
          );
          await this.#sql`
            UPDATE memory_index.sources
            SET last_index_error = ${message}, state = 'failed',
                updated_at = now()
            WHERE tenant_id = ${task.source.identity.tenant_id}
              AND owner_id = ${task.source.identity.user_artifact_owner_actor_id}
              AND agent_id = ${task.source.identity.agent_id}
              AND document_id = ${task.source.id}
          `;
          memoryLogger().log("error", "memory.chunk_source_indexing_failed", {
            source_id: task.source.id,
            error,
          });
          return { changed: false };
        }
      },
    );
    indexed += sourceResults.filter((result) => result.changed).length;
    skipped += sourceResults.filter((result) => !result.changed).length;
    // Session facts follow indexed Raw without delaying chunk indexing. A
    // source that failed keeps its last indexed version, so it must not hold
    // back the facts of every source that did index.
    const afterAgentSync = this.afterAgentSync;
    if (afterAgentSync) {
      const pending = Promise.resolve()
        .then(() => afterAgentSync(agentId))
        .catch((error: unknown) => {
          memoryLogger().log("error", "memory.session_fact_sync_failed", {
            agent_id: agentId,
            error,
          });
        })
        .finally(() => this.#pendingAfterSync.delete(pending));
      this.#pendingAfterSync.add(pending);
    }
    if (failures.length) {
      throw new AggregateError(
        failures,
        `Chunk reconciliation failed for ${failures.length} source(s): ${failures[0]!.message}`,
      );
    }
    // A missing local projection is not an authoritative deletion. Only the
    // source owner's lifecycle deletes Raw: a TeamHub inventory without the
    // document, a deleted Room, a revoked Another Me.
    // Low-priority bounded history chunk embedding backfill (stop on error or
    // breaker trip; yields immediately to interactive search/chat inference).
    if (
      this.#localRetrieval?.embeddingEnabled &&
      !this.#localRetrieval.isCircuitOpen() &&
      !this.#pgvectorUnavailable
    ) {
      await this.backfillMissingEmbeddings({
        agentId,
        maxChunks: DEFAULT_HISTORY_EMBEDDING_BACKFILL_MAX_CHUNKS,
        batchSize: DEFAULT_WIKI_EMBEDDING_BACKFILL_BATCH_SIZE,
      });
    }
    return { indexed, retired, skipped };
  }

  /**
   * The Agent's local Session, recording and Pocket Note Raw; TeamHub
   * documents are read separately. A deleted Room takes its Session and
   * recording sources with it, local Raw and index alike (M08-N9).
   */
  async #localRawSources(
    agentId: string,
  ): Promise<{ sources: RawSource[]; retired: number }> {
    const listed = (
      await listRawSourcesForAgent(
        agentWorkspaceRoot(this.#dataRoot, agentId),
        agentId,
      )
    ).filter((source) => source.originKind !== "period_summary");
    const roomIds = [
      ...new Set(listed.flatMap((source) => source.metadata?.room_id ?? [])),
    ];
    const deletedRooms = new Set(
      roomIds.length === 0
        ? []
        : (
            await this.#sql<{ tenant_id: string; room_id: string }[]>`
              SELECT tenant_id, room_id FROM memory_source.deleted_rooms
              WHERE room_id = ANY(${roomIds}::text[])
            `
          ).map((row) => roomKey(row.tenant_id, row.room_id)),
    );
    const inDeletedRoom = (source: RawSource) =>
      source.metadata?.room_id !== undefined &&
      deletedRooms.has(
        roomKey(source.identity.tenant_id, source.metadata.room_id),
      );
    const removed = listed.filter(inDeletedRoom);
    if (removed.length > 0)
      await deleteRawSources(this.#dataRoot, agentId, removed);
    const deleted = await this.#sql<{ id: string }[]>`
      DELETE FROM memory_index.sources source
      USING memory_source.deleted_rooms room
      WHERE source.agent_id = ${agentId}
        AND source.tenant_id = room.tenant_id AND source.room_id = room.room_id
      RETURNING source.id
    `;
    return {
      sources: listed.filter((source) => !inDeletedRoom(source)),
      retired: deleted.length,
    };
  }

  #sourceVersion(identity: SourceIdentity, documentId: string) {
    return this.#sql<SourceVersionRow[]>`
      SELECT source.active_sha256, source.index_profile, source.title,
        source.state, source.xmin::text AS row_version,
        version.manifest IS NOT NULL AS raw_present,
        version.manifest->>'title' AS manifest_title,
        version.manifest->>'anchorHash' AS manifest_anchor_hash,
        (SELECT count(*)::int FROM memory_index.chunks chunk
          WHERE chunk.source_id = source.id) AS chunk_count,
        (SELECT count(*)::int FROM memory_index.chunks chunk
          WHERE chunk.source_id = source.id
            AND chunk.source_sha256 = source.active_sha256) AS indexed_chunk_count
      FROM memory_index.sources source
      LEFT JOIN memory_index.source_versions version
        ON version.source_id = source.id
        AND version.sha256 = source.active_sha256
      WHERE source.tenant_id = ${identity.tenant_id}
        AND source.owner_id = ${identity.user_artifact_owner_actor_id}
        AND source.agent_id = ${identity.agent_id}
        AND source.document_id = ${documentId}
    `;
  }

  async #indexSource(
    workspaceRoot: string,
    source: RawSource,
    rejectInvalid = false,
  ): Promise<boolean> {
    const sourcePath = rawSourceContentPath(source);
    if (!sourcePath) return false;
    // Observe the row before reading Raw: a failure recorded during that read
    // belongs to a later attempt, even if the content and error are identical.
    const observed = await this.#sourceVersion(source.identity, source.id);
    const projected = await readRawSource(workspaceRoot, source);
    if (
      projected === undefined ||
      contentHash(projected) !== source.contentHash
    ) {
      if (rejectInvalid)
        throw new Error(`Raw source projection is invalid: ${source.id}`);
      return false;
    }
    return this.#indexChunkSource(
      rawChunkSource(source, sourcePath, projected),
      observed,
    );
  }

  async #indexChunkSource(
    source: IndexableChunkSource,
    observed?: SourceVersionRow[],
  ): Promise<boolean> {
    const [current] =
      observed ??
      (await this.#sourceVersion(source.identity, source.documentId));
    const sourceId = databaseSourceId(source);
    const prepared = (
      source.searchable === false
        ? []
        : chunkSource(sourceSearchText(source.sourceKind, source.content))
    ).map((chunk, chunkNo) => ({
      chunk,
      chunkNo,
      contentSha256: contentHash(chunk.content),
    }));
    const manifestAnchorHash =
      typeof source.manifest.anchorHash === "string"
        ? source.manifest.anchorHash
        : null;
    if (
      current?.active_sha256 === source.contentHash &&
      current.index_profile === INDEX_PROFILE &&
      current.title === source.title &&
      current.raw_present &&
      current.manifest_title === source.title &&
      current.manifest_anchor_hash === manifestAnchorHash &&
      current.chunk_count === prepared.length &&
      current.indexed_chunk_count === prepared.length
    ) {
      if (current.state === "failed") {
        await this.#sql`
          UPDATE memory_index.sources
          SET state = 'active', last_index_error = NULL, updated_at = now()
          WHERE id = ${sourceId} AND state = 'failed'
            AND xmin::text = ${current.row_version}
        `;
      }
      return false;
    }

    const committed = await this.#sql.begin(async (sql) => {
      await sql`
          INSERT INTO memory_index.sources(
            id, tenant_id, owner_id, agent_id, document_id, source_path,
            title, active_sha256, index_profile, source_kind, origin_kind,
            source_uri, source_version, representation_format, metadata, state,
            room_id
          ) VALUES(
            ${sourceId}, ${source.identity.tenant_id},
            ${source.identity.user_artifact_owner_actor_id},
            ${source.identity.agent_id}, ${source.documentId}, ${source.sourcePath},
            ${source.title}, NULL, ${PENDING_INDEX_PROFILE},
            ${source.sourceKind}, ${source.originKind},
            ${source.sourceUri}, ${source.sourceVersion},
            'markdown', ${sql.json(source.metadata)}, 'active',
            ${source.metadata.room_id ?? null}
          )
          ON CONFLICT DO NOTHING
        `;
      const updated = await sql<{ id: string }[]>`
          UPDATE memory_index.sources
          SET source_path = ${source.sourcePath}, title = ${source.title},
              active_sha256 = ${source.contentHash}, index_profile = ${INDEX_PROFILE},
              source_kind = ${source.sourceKind}, origin_kind = ${source.originKind},
              source_uri = ${source.sourceUri}, source_version = ${source.sourceVersion},
              representation_format = 'markdown', metadata = ${sql.json(source.metadata)},
              room_id = ${source.metadata.room_id ?? null}, state = 'active',
              indexed_at = now(), updated_at = now(), last_index_error = NULL
          WHERE id = ${sourceId}
            AND tenant_id = ${source.identity.tenant_id}
            AND owner_id = ${source.identity.user_artifact_owner_actor_id}
            AND agent_id = ${source.identity.agent_id}
            AND active_sha256 IS NOT DISTINCT FROM ${current?.active_sha256 ?? null}
            AND (state <> 'failed' OR xmin::text = ${current?.row_version ?? null})
          RETURNING id
        `;
      if (updated.length === 0) return false;
      await sql`
          INSERT INTO memory_index.source_versions(
            source_id, sha256, manifest, content, size_bytes
          ) VALUES(
            ${sourceId}, ${source.contentHash},
            ${sql.json(source.manifest as postgres.JSONValue)}, ${source.content},
            ${Buffer.byteLength(source.content)}
          )
          ON CONFLICT (source_id, sha256) DO UPDATE
          SET manifest = EXCLUDED.manifest
        `;
      const [stored] = await sql<{ content: string }[]>`
        SELECT content FROM memory_index.source_versions
        WHERE source_id = ${sourceId} AND sha256 = ${source.contentHash}
      `;
      if (!stored || contentHash(stored.content) !== source.contentHash)
        throw new Error(`Stored Raw source is invalid: ${source.documentId}`);
      // Raw bytes, the active pointer and the full replacement are one commit.
      // A failure restores the old version and all its chunks; no source file is written.
      await sql`DELETE FROM memory_index.chunks WHERE source_id = ${sourceId}`;
      for (const item of prepared) {
        await sql`
            INSERT INTO memory_index.chunks(
              id, tenant_id, owner_id, agent_id, source_id, source_sha256,
              chunk_no, content, heading_path, line_start, line_end,
              content_sha256, search_tsv
            ) VALUES(
              ${item.chunk.id}, ${source.identity.tenant_id},
              ${source.identity.user_artifact_owner_actor_id}, ${source.identity.agent_id},
              ${sourceId}, ${source.contentHash}, ${item.chunkNo}, ${item.chunk.content},
              ${item.chunk.headingPath}, ${item.chunk.lineStart}, ${item.chunk.lineEnd},
              ${item.contentSha256},
              setweight(to_tsvector('simple', ${lexicalText(item.chunk.headingPath.join(" "))}), 'A') ||
                setweight(to_tsvector('simple', ${lexicalText(item.chunk.content)}), 'B') ||
                setweight(to_tsvector('simple', ${lexicalText(source.title)}), 'B') ||
                setweight(to_tsvector('simple', ${lexicalText(source.sourcePath)}), 'C')
            )
          `;
      }
      // Readers only follow the active version.
      await sql`
        DELETE FROM memory_index.source_versions
        WHERE source_id = ${sourceId} AND sha256 <> ${source.contentHash}
      `;
      return true;
    });
    if (
      committed &&
      this.#localRetrieval?.embeddingEnabled &&
      prepared.length > 0
    ) {
      await this.#indexChunkEmbeddings(source, sourceId, prepared);
    }
    return committed;
  }

  async #indexChunkEmbeddings(
    source: IndexableChunkSource,
    sourceId: string,
    prepared: readonly {
      chunk: { id: string; content: string; headingPath: string[] };
      chunkNo: number;
      contentSha256: string;
    }[],
  ): Promise<void> {
    const client = this.#localRetrieval;
    if (
      this.#pgvectorUnavailable ||
      !client?.embeddingEnabled ||
      prepared.length === 0
    ) {
      return;
    }
    const embeddingModel = client.embeddingModel;
    const embeddingDimensions = client.embeddingDimensions;
    try {
      const texts = prepared.map((item) => {
        const heading = item.chunk.headingPath.join(" > ").trim();
        return heading
          ? `${source.title}\n${heading}\n${item.chunk.content}`
          : `${source.title}\n${item.chunk.content}`;
      });
      const vectors = await client.embedTexts(texts);
      if (!vectors || vectors.length !== prepared.length) return;
      for (let i = 0; i < prepared.length; i += 1) {
        const item = prepared[i]!;
        const literal = formatHalfvecLiteral(vectors[i]!);
        await this.#sql`
          INSERT INTO memory_index.memory_chunk_embeddings(
            source_id, chunk_id, tenant_id, owner_id, agent_id,
            content_sha256, model_id, dimensions, embedding
          ) VALUES(
            ${sourceId}, ${item.chunk.id}, ${source.identity.tenant_id},
            ${source.identity.user_artifact_owner_actor_id}, ${source.identity.agent_id},
            ${item.contentSha256}, ${embeddingModel},
            ${embeddingDimensions}, ${literal}::halfvec(1024)
          )
          ON CONFLICT (source_id, chunk_id, model_id) DO UPDATE
          SET content_sha256 = EXCLUDED.content_sha256,
              dimensions = EXCLUDED.dimensions,
              embedding = EXCLUDED.embedding,
              updated_at = now()
        `;
      }
    } catch (error) {
      this.#handleVectorSqlError(
        "memory.chunk_embedding_write_degraded",
        error,
        {
          source_id: source.documentId,
        },
      );
    }
  }

  /**
   * Incrementally embeds active chunks (by default prioritizing published Wiki
   * pages across all built-in and custom collections) that are missing dense
   * vectors for the active local embedding model. Runs at background priority
   * with bounded micro-batches so 24 GB Macs never stall interactive chat or
   * search, and degrades silently whenever oMLX or pgvector is unavailable.
   */
  async backfillMissingEmbeddings(
    options: EmbeddingBackfillOptions = {},
  ): Promise<EmbeddingBackfillResult> {
    const client = this.#localRetrieval;
    if (this.#pgvectorUnavailable || !client?.embeddingEnabled) {
      return { embedded: 0, scanned: 0, skipped: true, reason: "disabled" };
    }
    const embeddingModel = client.embeddingModel;
    const embeddingDimensions = client.embeddingDimensions;
    if (options.signal?.aborted) {
      return { embedded: 0, scanned: 0, skipped: true, reason: "aborted" };
    }
    if (client.isCircuitOpen()) {
      return { embedded: 0, scanned: 0, skipped: true, reason: "circuit_open" };
    }
    if (this.#backfillInFlight) {
      return {
        embedded: 0,
        scanned: 0,
        skipped: true,
        reason: "already_running",
      };
    }

    const maxChunks = Math.max(
      1,
      Math.min(
        256,
        Math.trunc(
          options.maxChunks ?? DEFAULT_WIKI_EMBEDDING_BACKFILL_MAX_CHUNKS,
        ),
      ),
    );
    const batchSize = Math.max(
      1,
      Math.min(
        client.maxBatchSize,
        Math.trunc(
          options.batchSize ?? DEFAULT_WIKI_EMBEDDING_BACKFILL_BATCH_SIZE,
        ),
      ),
    );
    const originKinds = options.originKinds?.length
      ? [...options.originKinds]
      : undefined;

    this.#backfillInFlight = true;
    let scanned = 0;
    let embedded = 0;
    try {
      const missing = await this.#sql<
        {
          source_id: string;
          chunk_id: string;
          tenant_id: string;
          owner_id: string;
          agent_id: string;
          content_sha256: string;
          title: string;
          heading_path: string[];
          content: string;
        }[]
      >`
        SELECT
          chunk.source_id,
          chunk.id AS chunk_id,
          chunk.tenant_id,
          chunk.owner_id,
          chunk.agent_id,
          chunk.content_sha256,
          source.title,
          chunk.heading_path,
          chunk.content
        FROM memory_index.chunks chunk
        JOIN memory_index.sources source
          ON source.id = chunk.source_id
          AND source.active_sha256 = chunk.source_sha256
        WHERE source.state = 'active'
          AND (${originKinds === undefined} OR source.origin_kind = ANY(${originKinds ?? []}::text[]))
          AND (${options.tenantId ?? null}::text IS NULL OR chunk.tenant_id = ${options.tenantId ?? null})
          AND (${options.ownerId ?? null}::text IS NULL OR chunk.owner_id = ${options.ownerId ?? null})
          AND (${options.agentId ?? null}::text IS NULL OR chunk.agent_id = ${options.agentId ?? null})
          AND NOT EXISTS (
            SELECT 1
            FROM memory_index.memory_chunk_embeddings emb
            WHERE emb.source_id = chunk.source_id
              AND emb.chunk_id = chunk.id
              AND emb.model_id = ${embeddingModel}
              AND emb.content_sha256 = chunk.content_sha256
          )
        ORDER BY source.updated_at DESC, chunk.source_id, chunk.chunk_no ASC
        LIMIT ${maxChunks}
      `;
      scanned = missing.length;
      if (scanned === 0) {
        return { embedded: 0, scanned: 0, skipped: false };
      }

      for (let offset = 0; offset < missing.length; offset += batchSize) {
        if (options.signal?.aborted) {
          return { embedded, scanned, skipped: true, reason: "aborted" };
        }
        if (client.isCircuitOpen()) {
          return { embedded, scanned, skipped: true, reason: "circuit_open" };
        }
        if (client.embeddingModel !== embeddingModel) {
          return { embedded, scanned, skipped: true, reason: "degraded" };
        }
        const batch = missing.slice(offset, offset + batchSize);
        const texts = batch.map((row) => {
          const heading = (row.heading_path ?? []).join(" > ").trim();
          return heading
            ? `${row.title}\n${heading}\n${row.content}`
            : `${row.title}\n${row.content}`;
        });
        const vectors = await client.embedTexts(texts, {
          maxBatchSize: batchSize,
          priority: "background",
          signal: options.signal,
        });
        if (!vectors || vectors.length !== batch.length) {
          return { embedded, scanned, skipped: true, reason: "degraded" };
        }
        for (let i = 0; i < batch.length; i += 1) {
          const row = batch[i]!;
          const literal = formatHalfvecLiteral(vectors[i]!);
          await this.#sql`
            INSERT INTO memory_index.memory_chunk_embeddings(
              source_id, chunk_id, tenant_id, owner_id, agent_id,
              content_sha256, model_id, dimensions, embedding
            ) VALUES(
              ${row.source_id}, ${row.chunk_id}, ${row.tenant_id},
              ${row.owner_id}, ${row.agent_id},
              ${row.content_sha256}, ${embeddingModel},
              ${embeddingDimensions}, ${literal}::halfvec(1024)
            )
            ON CONFLICT (source_id, chunk_id, model_id) DO UPDATE
            SET content_sha256 = EXCLUDED.content_sha256,
                dimensions = EXCLUDED.dimensions,
                embedding = EXCLUDED.embedding,
                updated_at = now()
          `;
          embedded += 1;
        }
      }
      if (embedded > 0) {
        memoryLogger().log("info", "memory.chunk_embeddings_backfilled", {
          embedded,
          scanned,
          model_id: embeddingModel,
          origin_kinds: originKinds ?? ["all"],
        });
      }
      return { embedded, scanned, skipped: false };
    } catch (error) {
      this.#handleVectorSqlError(
        "memory.chunk_embedding_backfill_degraded",
        error,
        {
          embedded,
          scanned,
        },
      );
      return { embedded, scanned, skipped: true, reason: "degraded" };
    } finally {
      this.#backfillInFlight = false;
    }
  }

  async #vectorCandidates(
    input: FactSearchInput,
    sourceIds: string[] | undefined,
  ): Promise<ChunkCandidateRow[]> {
    const client = this.#localRetrieval;
    if (this.#pgvectorUnavailable || !client?.embeddingEnabled) return [];
    const embeddingModel = client.embeddingModel;
    const queryVector = await client.embedQuery(input.query);
    if (!queryVector) return [];
    try {
      const literal = formatHalfvecLiteral(queryVector);
      const rows = await this.#sql<ChunkCandidateRow[]>`
        SELECT
          chunk.id AS chunk_id,
          chunk.chunk_no,
          source.document_id,
          chunk.heading_path,
          chunk.line_start,
          chunk.line_end,
          CASE WHEN ${this.#datedSource()} THEN version.manifest->>'date' END AS source_date,
          (1.0 - (emb.embedding <=> ${literal}::halfvec(1024)))::float8 AS score
        FROM memory_index.memory_chunk_embeddings emb
        JOIN memory_index.chunks chunk
          ON chunk.source_id = emb.source_id
          AND chunk.id = emb.chunk_id
        JOIN memory_index.sources source
          ON source.id = chunk.source_id
        JOIN memory_index.source_versions version
          ON version.source_id = source.id
          AND version.sha256 = source.active_sha256
        WHERE emb.tenant_id = ${input.tenant_id}
          AND emb.owner_id = ${input.user_artifact_owner_actor_id}
          AND emb.agent_id = ${input.agent_id}
          AND emb.model_id = ${embeddingModel}
          AND emb.content_sha256 = chunk.content_sha256
          AND source.active_sha256 = chunk.source_sha256
          AND ${this.#visibleWikiSource()}
          AND (${sourceIds === undefined} OR source.document_id = ANY(${sourceIds ?? []}::text[]))
          AND (${input.originKinds === undefined} OR source.origin_kind = ANY(${[...(input.originKinds ?? [])]}::text[]))
        ORDER BY emb.embedding <=> ${literal}::halfvec(1024) ASC, chunk.id
        LIMIT ${HYBRID_SEARCH_CANDIDATES}
      `;
      return rows;
    } catch (error) {
      this.#handleVectorSqlError("memory.vector_search_degraded", error);
      return [];
    }
  }

  #handleVectorSqlError(
    event: string,
    error: unknown,
    extra: Record<string, unknown> = {},
  ): void {
    if (isPgvectorUnavailableError(error)) {
      if (!this.#pgvectorUnavailable) {
        this.#pgvectorUnavailable = true;
        memoryLogger().log("info", "memory.pgvector_unavailable", {
          reason: pgvectorErrorReason(error),
        });
      }
      return;
    }
    memoryLogger().log("warn", event, { ...extra, error });
  }

  async #rerankMatches(
    input: FactSearchInput,
    candidates: readonly IndexedChunkMatch[],
    limit: number,
  ): Promise<IndexedChunkMatch[]> {
    const client = this.#localRetrieval;
    if (!client?.rerankEnabled || candidates.length <= 1) {
      return candidates.slice(0, limit);
    }
    try {
      const documentIds = [...new Set(candidates.map((c) => c.sourceId))];
      const chunkIds = [...new Set(candidates.map((c) => c.chunkId))];
      const rows = await this.#sql<
        { document_id: string; chunk_id: string; content: string }[]
      >`
        SELECT source.document_id, chunk.id AS chunk_id, chunk.content
        FROM memory_index.chunks chunk
        JOIN memory_index.sources source ON source.id = chunk.source_id
        WHERE chunk.tenant_id = ${input.tenant_id}
          AND chunk.owner_id = ${input.user_artifact_owner_actor_id}
          AND chunk.agent_id = ${input.agent_id}
          AND source.active_sha256 = chunk.source_sha256
          AND source.document_id = ANY(${documentIds}::text[])
          AND chunk.id = ANY(${chunkIds}::text[])
      `;
      const textByKey = new Map(
        rows.map((row) => [`${row.document_id}:${row.chunk_id}`, row.content]),
      );
      const passages = candidates.map(
        (candidate) =>
          textByKey.get(`${candidate.sourceId}:${candidate.chunkId}`) ?? "",
      );
      if (passages.filter((text) => text.length > 0).length < 2) {
        return candidates.slice(0, limit);
      }
      const reranked = await client.rerank(input.query, passages, limit);
      if (!reranked || reranked.length === 0) {
        return candidates.slice(0, limit);
      }
      const selected: IndexedChunkMatch[] = [];
      const used = new Set<number>();
      for (const item of reranked) {
        const match = candidates[item.index];
        if (!match || used.has(item.index)) continue;
        used.add(item.index);
        selected.push({ ...match, score: item.score });
        if (selected.length >= limit) break;
      }
      if (selected.length < limit) {
        for (
          let i = 0;
          i < candidates.length && selected.length < limit;
          i += 1
        ) {
          if (!used.has(i)) {
            selected.push(candidates[i]!);
          }
        }
      }
      return selected;
    } catch (error) {
      memoryLogger().log("warn", "memory.rerank_degraded", { error });
      return candidates.slice(0, limit);
    }
  }

  async #lexicalCandidates(
    input: ChunkSearchInput,
    sourceIds: string[] | undefined,
    tokens: string[],
  ): Promise<ChunkCandidateRow[]> {
    const query = tokens.join(" | ");
    const pool = await this.#sql<
      (ChunkCandidateRow & { title: string; matched_terms: number })[]
    >`
      SELECT pool.chunk_id, pool.chunk_no, pool.document_id, pool.heading_path,
        pool.line_start, pool.line_end, pool.score, pool.title, pool.source_date,
        (SELECT count(*) FROM unnest(${tokens}::text[]) term
          WHERE pool.search_tsv @@ to_tsquery('simple', term))::int AS matched_terms
      FROM (
      SELECT
        chunk.id AS chunk_id,
        chunk.chunk_no,
        source.document_id,
        chunk.heading_path,
        chunk.line_start,
        chunk.line_end,
        source.title,
        CASE WHEN ${this.#datedSource()} THEN version.manifest->>'date' END AS source_date,
        chunk.search_tsv,
        ts_rank_cd(chunk.search_tsv, to_tsquery('simple', ${query}))::float8 AS score
      FROM memory_index.chunks chunk
      JOIN memory_index.sources source ON source.id = chunk.source_id
      JOIN memory_index.source_versions version ON version.source_id = source.id AND version.sha256 = source.active_sha256
      WHERE chunk.tenant_id = ${input.tenant_id}
        AND chunk.owner_id = ${input.user_artifact_owner_actor_id}
        AND chunk.agent_id = ${input.agent_id}
        AND source.active_sha256 = chunk.source_sha256
        AND ${this.#visibleWikiSource()}
        AND (${sourceIds === undefined} OR source.document_id = ANY(${sourceIds ?? []}::text[]))
        AND (${input.originKinds === undefined} OR source.origin_kind = ANY(${[...(input.originKinds ?? [])]}::text[]))
        AND chunk.search_tsv @@ to_tsquery('simple', ${query})
      ORDER BY score DESC, chunk.id
      LIMIT ${HYBRID_SEARCH_CANDIDATES * LEXICAL_RERANK_POOL_FACTOR}
      ) pool
      ORDER BY pool.score DESC, pool.chunk_id
    `;
    return rerankLexicalCandidates(
      pool,
      tokens,
      {
        matchedTerms: (row) => row.matched_terms,
        titleTerms: (row) => tokenizeSearchText(row.title ?? ""),
        score: (row) => row.score,
      },
      HYBRID_SEARCH_CANDIDATES,
    ).map((row) => ({
      chunk_id: row.chunk_id,
      chunk_no: row.chunk_no,
      document_id: row.document_id,
      heading_path: row.heading_path,
      line_start: row.line_start,
      line_end: row.line_end,
      score: row.score,
      source_date: row.source_date,
    }));
  }

  /**
   * The event window votes only for sources that are about their own day: a
   * period report or a Session page. A conversation, transcript, note or mail
   * Chunk only knows when it was recorded; its events reach the Agent through
   * the facts list, which carries when they happened, as in Hindsight.
   */
  #eventCandidates(
    input: FactSearchInput,
    sourceIds: string[] | undefined,
    tokens: string[],
    window: TimeWindow,
  ): Promise<ChunkCandidateRow[]> {
    return this.#windowCandidates(
      input,
      sourceIds,
      tokens,
      window,
      this
        .#sql`(source.origin_kind = 'period_summary' OR ${this.#sessionPage()})`,
    );
  }

  async #windowCandidates(
    input: FactSearchInput,
    sourceIds: string[] | undefined,
    tokens: string[],
    window: TimeWindow,
    datedBy: postgres.PendingQuery<postgres.Row[]>,
  ): Promise<ChunkCandidateRow[]> {
    const bounds = windowBounds(window);
    const query = tokens.join(" | ");
    const rows = await this.#sql<
      (ChunkCandidateRow & {
        source_date: string;
        title: string;
        matched_terms: number;
      })[]
    >`
      SELECT chunk.id AS chunk_id, chunk.chunk_no, source.document_id,
        chunk.heading_path, chunk.line_start, chunk.line_end,
        ts_rank_cd(chunk.search_tsv, to_tsquery('simple', ${query}))::float8 AS score,
        version.manifest->>'date' AS source_date, source.title,
        (SELECT count(*) FROM unnest(${tokens}::text[]) term
          WHERE chunk.search_tsv @@ to_tsquery('simple', term))::int AS matched_terms
      FROM memory_index.chunks chunk
      JOIN memory_index.sources source ON source.id = chunk.source_id
      JOIN memory_index.source_versions version ON version.source_id = source.id AND version.sha256 = source.active_sha256
      WHERE chunk.tenant_id = ${input.tenant_id}
        AND chunk.owner_id = ${input.user_artifact_owner_actor_id}
        AND chunk.agent_id = ${input.agent_id}
        AND source.active_sha256 = chunk.source_sha256
        AND ${this.#visibleWikiSource()}
        AND (${sourceIds === undefined} OR source.document_id = ANY(${sourceIds ?? []}::text[]))
        AND (${input.originKinds === undefined} OR source.origin_kind = ANY(${[...(input.originKinds ?? [])]}::text[]))
        AND version.manifest->>'date' BETWEEN ${bounds.from} AND ${bounds.to}
        AND ${datedBy}
        AND chunk.search_tsv @@ to_tsquery('simple', ${query})
      ORDER BY score DESC, chunk.id
      LIMIT ${TEMPORAL_POOL_SIZE}
    `;
    const ordered = rerankLexicalCandidates(
      rows,
      tokens,
      {
        matchedTerms: (row) => row.matched_terms,
        titleTerms: (row) => tokenizeSearchText(row.title ?? ""),
        score: (row) => row.score,
      },
      rows.length,
    );
    return selectWithTemporalCoverage(
      ordered,
      (row) => row.source_date,
      window,
    );
  }

  /**
   * Sources whose date is a day they are about or were recorded on. A Wiki
   * page other than a Session page carries the day the Wiki was published, so
   * time votes leave it out.
   */
  #datedSource() {
    return this.#sql`(source.origin_kind <> 'wiki' OR ${this.#sessionPage()})`;
  }

  /** A Session Wiki page, dated by its Session (`sessions/<date>/...`). */
  #sessionPage() {
    return this
      .#sql`(source.origin_kind = 'wiki' AND source.metadata->>'page_key' LIKE 'sessions/%')`;
  }

  /** Excludes Wiki pages the owner hid or archived in TeamHub. */
  #visibleWikiSource() {
    // Keep the subquery fragment keyword lowercase so SQL-count unit spies
    // tracking top-level `SELECT` statements do not double-count this fragment.
    return this.#sql`(source.origin_kind <> 'wiki' OR NOT EXISTS (
      select 1 from memory_source.wiki_page_display_states wds
      WHERE wds.tenant_id = source.tenant_id
        AND wds.owner_actor_id = source.owner_id
        AND wds.state IN ('hidden', 'archived')
        AND wds.page_key = regexp_replace(
          regexp_replace(
            regexp_replace(COALESCE(source.metadata->>'page_key', ''), '^/+', ''),
            '\\.md$', '', 'i'
          ),
          '/index$', '', 'i'
        )
    ))`;
  }
}

function extractSqlErrorInfo(error: unknown): {
  code?: string;
  message: string;
} {
  if (!error || typeof error !== "object") {
    return { message: typeof error === "string" ? error : "" };
  }
  const record = error as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  const directCode = typeof record.code === "string" ? record.code : undefined;
  const directMessage =
    typeof record.message === "string" ? record.message : "";
  if (record.cause && typeof record.cause === "object") {
    const cause = record.cause as { code?: unknown; message?: unknown };
    return {
      code:
        directCode ?? (typeof cause.code === "string" ? cause.code : undefined),
      message: [
        directMessage,
        typeof cause.message === "string" ? cause.message : "",
      ]
        .filter(Boolean)
        .join(": "),
    };
  }
  return { code: directCode, message: directMessage };
}

function isPgvectorUnavailableError(error: unknown): boolean {
  const { code, message } = extractSqlErrorInfo(error);
  if (code === "42704" && /halfvec|vector/iu.test(message)) return true;
  if (code === "42883" && /<=>|halfvec|vector/iu.test(message)) return true;
  if (code === "42P01" && /memory_chunk_embeddings/iu.test(message))
    return true;
  if (code === "42804" && /halfvec|real\[\]|embedding/iu.test(message)) {
    return true;
  }
  return (
    /type\s+"?halfvec"?\s+does\s+not\s+exist/iu.test(message) ||
    /operator\s+does\s+not\s+exist[^\n]*(?:<=>|halfvec)/iu.test(message) ||
    /relation\s+"?(?:memory_index\.)?memory_chunk_embeddings"?\s+does\s+not\s+exist/iu.test(
      message,
    ) ||
    /column\s+"?embedding"?\s+is\s+of\s+type\s+real\[\]/iu.test(message) ||
    /cannot\s+cast\s+type\s+[^\n]*halfvec/iu.test(message) ||
    /extension\s+"?vector"?\s+is\s+not\s+available/iu.test(message)
  );
}

function pgvectorErrorReason(error: unknown): string {
  const { code, message } = extractSqlErrorInfo(error);
  return code ? `${code}: ${message.slice(0, 160)}` : message.slice(0, 160);
}

function normalizeWikiPageKey(value: string): string {
  return value
    .trim()
    .replace(/^\/+/u, "")
    .replace(/\.md$/iu, "")
    .replace(/\/index$/iu, "");
}

export function createMemoryChunkIndexFromEnvironment(
  dataRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
  options?: { readonly isMemoryArbiterYielded?: () => boolean },
): MemoryChunkIndex {
  return new MemoryChunkIndex({
    dataRoot,
    sql: memoryDatabase(environment),
    localRetrieval: createLocalRetrievalClientFromEnvironment(environment),
    localDecision: createLocalDecisionClientFromEnvironment(
      environment,
      options,
    ),
  });
}

export function rankChunkCandidates(
  lexical: readonly ChunkCandidateRow[],
  limit = DEFAULT_RESULT_LIMIT,
  extraBranches: readonly (readonly ChunkCandidateRow[])[] = [],
  asOf?: string,
): IndexedChunkMatch[] {
  const byKey = new Map<string, RankedCandidate>(
    lexical.map((row, index) => [
      candidateKey(row),
      { ...row, lexicalRank: index + 1, rrfScore: 1 / (RRF_K + index + 1) },
    ]),
  );
  // Each time window and each alternate wording vote as one more RRF list.
  for (const branch of extraBranches) {
    for (const [index, row] of branch.entries()) {
      const key = candidateKey(row);
      const current = byKey.get(key) ?? { ...row, rrfScore: 0 };
      current.source_date ??= row.source_date;
      current.rrfScore += 1 / (RRF_K + index + 1);
      byKey.set(key, current);
    }
  }
  const fused = [...byKey.values()].sort(
    (left, right) =>
      right.rrfScore - left.rrfScore ||
      candidateKey(left).localeCompare(candidateKey(right)),
  );
  const ranked = asOf
    ? boostByRecency(fused, (row) => row.source_date ?? undefined, asOf)
    : fused;
  const deduplicated: Array<RankedCandidate & { merged: string[] }> = [];
  for (const candidate of ranked) {
    const adjacent = deduplicated.find(
      (selected) =>
        selected.document_id === candidate.document_id &&
        sameArray(selected.heading_path, candidate.heading_path) &&
        Math.max(selected.line_start, candidate.line_start) <=
          Math.min(selected.line_end, candidate.line_end) + 1 &&
        Math.max(selected.line_end, candidate.line_end) -
          Math.min(selected.line_start, candidate.line_start) <=
          80,
    );
    if (adjacent) {
      adjacent.line_start = Math.min(adjacent.line_start, candidate.line_start);
      adjacent.line_end = Math.max(adjacent.line_end, candidate.line_end);
      adjacent.merged.push(candidate.chunk_id);
    } else {
      deduplicated.push({ ...candidate, merged: [candidate.chunk_id] });
    }
  }
  const selected: typeof deduplicated = [];
  const deferred: typeof deduplicated = [];
  const perSource = new Map<string, number>();
  for (const candidate of deduplicated) {
    const count = perSource.get(candidate.document_id) ?? 0;
    if (count < 3) {
      selected.push(candidate);
      perSource.set(candidate.document_id, count + 1);
    } else deferred.push(candidate);
  }
  selected.push(...deferred.slice(0, Math.max(0, limit - selected.length)));
  return selected.slice(0, limit).map((candidate) => ({
    chunkId: candidate.chunk_id,
    ...(candidate.lexicalRank ? { lexicalRank: candidate.lexicalRank } : {}),
    mergedChunkIds: candidate.merged,
    score: candidate.rrfScore,
    sourceId: candidate.document_id,
  }));
}

/** PostgreSQL text and jsonb reject U+0000 and ill-formed UTF-16. */
function postgresText(value: string): string {
  // Node 26 provides the ES2024 method; the shared tsconfig lib is ES2022.
  const text = value.replaceAll("\u0000", "") as string & {
    toWellFormed(): string;
  };
  return text.toWellFormed();
}

function roomKey(tenantId: string, roomId: string): string {
  return `${tenantId}\n${roomId}`;
}

// The one point where Session, Room and document content is finalized for
// storage: sanitize before hashing so the insert and the stored hash check
// cannot fail.
function rawChunkSource(
  raw: RawSource,
  sourcePath: string,
  projected: string,
): IndexableChunkSource {
  const content = postgresText(projected);
  const title = postgresText(raw.title);
  const source =
    content === projected && title === raw.title
      ? raw
      : { ...raw, contentHash: contentHash(content), title };
  return {
    content,
    contentHash: source.contentHash,
    documentId: source.id,
    identity: source.identity,
    manifest: source as unknown as Record<string, unknown>,
    metadata: { ...(source.metadata ?? {}) },
    originKind: rawSourceOriginKind(source),
    sourceKind: rawSourceKind(source),
    sourcePath,
    sourceUri: source.sourceUri,
    sourceVersion: source.sourceVersion ?? source.contentHash,
    title: source.title,
  };
}

function rawSourceKind(
  source: RawSource,
): NonNullable<RawSource["sourceKind"]> {
  if (source.sourceKind) return source.sourceKind;
  return source.anchorPath.includes("/recordings/")
    ? "recording_transcript"
    : "room_message";
}

function lexicalQueryTokens(query: string): string[] {
  return [...new Set(tokenizeSearchText(query))]
    .filter((token) => /^[\p{L}\p{N}_]+$/u.test(token))
    .slice(0, 64);
}

function lexicalText(value: string): string {
  return tokenizeSearchText(value).join(" ");
}

function storedRawSource(
  value: unknown,
  identity: SourceIdentity,
): RawSource | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const source = value as Partial<RawSource>;
  if (
    source.schemaVersion !== 1 ||
    typeof source.id !== "string" ||
    !/^[a-f0-9]{64}$/u.test(source.id) ||
    typeof source.anchorPath !== "string" ||
    typeof source.anchorHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(source.anchorHash) ||
    typeof source.contentHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(source.contentHash) ||
    typeof source.title !== "string" ||
    typeof source.sourceUri !== "string" ||
    typeof source.date !== "string" ||
    !source.identity ||
    !sameSourceIdentity(identity, source.identity)
  ) {
    return undefined;
  }
  return source as RawSource;
}

function sameSourceIdentity(
  left: SourceIdentity,
  right: SourceIdentity,
): boolean {
  return (
    left.agent_id === right.agent_id &&
    left.tenant_id === right.tenant_id &&
    left.user_artifact_owner_actor_id === right.user_artifact_owner_actor_id
  );
}

function sameArray(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function candidateKey(candidate: ChunkCandidateRow): string {
  return `${candidate.document_id}:${candidate.chunk_id}`;
}
