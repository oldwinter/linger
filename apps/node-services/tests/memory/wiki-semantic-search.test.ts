import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MemoryChunkIndex } from "../../src/memory/chunk-index.js";
import type { MemoryScheduleConfig } from "../../src/memory/config.js";
import {
  DEFAULT_LOCAL_EMBED_BATCH_SIZE,
  DEFAULT_LOCAL_EMBED_MAX_INPUT_CHARS,
  DEFAULT_LOCAL_RERANK_MAX_DOC_CHARS,
  LocalRetrievalClient,
} from "../../src/memory/local-retrieval-client.js";
import { MemoryScheduler } from "../../src/memory/scheduler.js";
import { startMemoryServer } from "../../src/memory/server.js";
import {
  averageNormalizedVectors,
  buildWikiSnippet,
  getRelatedPersonalWikiPages,
  normalizeWikiPageKey,
  parseHalfvecVector,
  searchPersonalWiki,
  wikiCollectionFromPageKey,
} from "../../src/memory/wiki-semantic-search.js";
import type { AnotherMeSubject } from "../../src/memory/types.js";

function unitVector(dims: number, hotIndex: number): number[] {
  const vec = new Array<number>(dims).fill(0);
  vec[hotIndex % dims] = 1;
  return vec;
}

const subject: AnotherMeSubject = {
  tenantId: "tenant_acme",
  agentActorId: "actor_agent_1",
  agentDisplayName: "Another Me",
  agentManagementId: "agent_1",
  memorySubjectKey: "agent_1",
  representedHumanAccountId: "account_alice",
  representedHumanActorId: "actor_alice",
  representedHumanDisplayName: "Alice",
};

const schedule: MemoryScheduleConfig = {
  concurrency: 1,
  timeZone: "UTC",
  weeklyDay: 1,
};

async function startMockOMLX(
  handler: (
    req: http.IncomingMessage,
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      if (raw.trim()) {
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
      }
      Promise.resolve(handler(req, parsed, res)).catch(() => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end();
        }
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe("Wiki semantic search helpers", () => {
  it("extracts built-in and custom collection slugs and normalizes page keys", () => {
    expect(wikiCollectionFromPageKey("projects/atlas.md")).toBe("projects");
    expect(wikiCollectionFromPageKey("decisions/adr-001.md")).toBe("decisions");
    expect(wikiCollectionFromPageKey("/custom_notes/reading.md")).toBe(
      "custom_notes",
    );
    expect(wikiCollectionFromPageKey("overview.md")).toBe("general");
    expect(normalizeWikiPageKey("/Projects/Atlas.md")).toBe("projects/atlas");
    expect(normalizeWikiPageKey("decisions/index.md")).toBe("decisions");
  });

  it("parses halfvec literals and computes L2-normalized vector centroids", () => {
    expect(parseHalfvecVector("[0.5, -0.5, 0, 1]")).toEqual([0.5, -0.5, 0, 1]);
    expect(parseHalfvecVector("invalid")).toBeUndefined();
    const centroid = averageNormalizedVectors([
      [1, 0, 0, 0],
      [0, 1, 0, 0],
    ]);
    expect(centroid).toBeDefined();
    expect(centroid![0]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(centroid![1]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(centroid![2]).toBe(0);
  });

  it("strips Markdown syntax and centers snippets around matched query terms", () => {
    const snippet = buildWikiSnippet(
      `---\n{"type":"Project"}\n---\n# Atlas\n\n${"Context padding ".repeat(14)}**Deployment topology** uses [[topics/omlx|oMLX]] local caching.${" Trailing detail".repeat(12)}`,
      "deployment topology",
      120,
    );
    expect(snippet).toContain("Deployment topology");
    expect(snippet).toContain("oMLX");
    expect(snippet).not.toContain("**");
    expect(snippet).not.toContain("[[");
    expect(snippet.length).toBeLessThanOrEqual(124);
  });
});

describe("searchPersonalWiki hybrid and lexical fallback", () => {
  const servers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.();
    }
  });

  it("combines lexical and oMLX semantic hits across built-in and custom collections and reranks top candidates", async () => {
    const cacheHeaders: Array<string | undefined> = [];
    const mock = await startMockOMLX((req, body, res) => {
      cacheHeaders.push(
        req.headers["x-omlx-cache-store"] as string | undefined,
      );
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/embeddings") {
        const inputs = (body.input as string[]) ?? [];
        res.end(
          JSON.stringify({
            data: inputs.map((_, index) => ({
              index,
              embedding: unitVector(4, 1),
            })),
          }),
        );
        return;
      }
      if (req.url === "/v1/rerank") {
        const docs = (body.documents as string[]) ?? [];
        const results = docs.map((doc, index) => ({
          index,
          relevance_score: doc.includes("ADR-001")
            ? 0.96
            : doc.includes("Atlas")
              ? 0.82
              : 0.45,
        }));
        res.end(JSON.stringify({ results }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(mock.close);

    const sqlMock = vi.fn(async (parts: TemplateStringsArray) => {
      const query = parts.join("?");
      if (query.includes("memory_chunk_embeddings")) {
        return [
          {
            page_key: "decisions/adr-001.md",
            document_id: "doc_adr_001",
            title: "ADR-001 Unified Memory Cache",
            heading_path: ["Architecture", "Cache Budget"],
            content:
              "ADR-001 limits prefix cache allocation on 24 GB Macs to keep chat responsive.",
            score: 0.91,
          },
          {
            page_key: "projects/atlas.md",
            document_id: "doc_atlas",
            title: "Project Atlas",
            heading_path: ["Deployment"],
            content:
              "Atlas rollout timeline and memory budget guardrails for local inference.",
            score: 0.78,
          },
        ];
      }
      return [
        {
          page_key: "projects/atlas.md",
          document_id: "doc_atlas",
          title: "Project Atlas",
          heading_path: ["Deployment"],
          content:
            "Atlas rollout timeline and memory budget guardrails for local inference.",
          score: 0.85,
        },
        {
          page_key: "topics/kw-only.md",
          document_id: "doc_kw",
          title: "Budget Checklist",
          heading_path: [],
          content: "Quarterly budget allocation spreadsheet notes.",
          score: 0.65,
        },
      ];
    });

    const localRetrieval = new LocalRetrievalClient({
      enabled: true,
      baseUrl: mock.url,
      embeddingDimensions: 4,
    });

    const response = await searchPersonalWiki(
      {
        tenant_id: "tenant_acme",
        owner_actor_id: "actor_alice",
        query: "memory budget architecture",
        limit: 10,
      },
      {
        sql: sqlMock as never,
        localRetrieval,
        loadSubjects: async () => [subject],
      },
    );

    expect(response.mode).toBe("hybrid");
    expect(response.reranked).toBe(true);
    expect(cacheHeaders).toEqual(["off", "off"]);
    expect(response.items.map((item) => item.page_key)).toEqual([
      "decisions/adr-001.md",
      "projects/atlas.md",
      "topics/kw-only.md",
    ]);
    expect(response.items[0]).toMatchObject({
      page_key: "decisions/adr-001.md",
      document_id: "doc_adr_001",
      collection: "decisions",
      match_source: "semantic",
      heading: "Architecture > Cache Budget",
      score: 0.96,
    });
    expect(response.items[1]).toMatchObject({
      page_key: "projects/atlas.md",
      match_source: "hybrid",
      score: 0.82,
    });
    expect(response.items[2]).toMatchObject({
      page_key: "topics/kw-only.md",
      match_source: "lexical",
    });
  });

  it("degrades seamlessly to lexical mode when oMLX is offline or times out", async () => {
    const slowMock = await startMockOMLX(async (_req, _body, res) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (!res.writableEnded) {
        res.statusCode = 503;
        res.end();
      }
    });
    servers.push(slowMock.close);

    const sqlMock = vi.fn(async (parts: TemplateStringsArray) => {
      const query = parts.join("?");
      if (query.includes("memory_chunk_embeddings")) {
        throw new Error("vector SQL should not run after embed timeout");
      }
      return [
        {
          page_key: "projects/launch.md",
          document_id: "doc_launch",
          title: "Launch Plan",
          heading_path: ["Milestones"],
          content: "Launch plan milestones and rollback steps.",
          score: 0.9,
        },
      ];
    });

    const localRetrieval = new LocalRetrievalClient({
      enabled: true,
      baseUrl: slowMock.url,
      embeddingDimensions: 4,
      embedTimeoutMs: 60,
      rerankTimeoutMs: 60,
    });

    const response = await searchPersonalWiki(
      {
        tenant_id: "tenant_acme",
        owner_actor_id: "actor_alice",
        query: "Launch",
      },
      {
        sql: sqlMock as never,
        localRetrieval,
        loadSubjects: async () => [subject],
      },
    );

    expect(response.mode).toBe("lexical");
    expect(response.reranked).toBe(false);
    expect(response.items).toHaveLength(1);
    expect(response.items[0]).toMatchObject({
      page_key: "projects/launch.md",
      document_id: "doc_launch",
      match_source: "lexical",
    });
  });
});

describe("getRelatedPersonalWikiPages semantic and lexical recommendations", () => {
  it("recommends Top-K implicit related pages by chunk embedding similarity and excludes explicit links", async () => {
    const sqlMock = vi.fn(async (parts: TemplateStringsArray) => {
      const query = parts.join("?");
      if (query.includes("SELECT") && query.includes("AS source_id")) {
        return [
          {
            source_id: "mis_target",
            page_key: "projects/atlas.md",
            title: "Project Atlas",
          },
        ];
      }
      if (query.includes("embedding_text")) {
        return [
          { model_id: "Qwen3-Embedding-0.6B", embedding_text: "[1,0,0,0]" },
          { model_id: "Qwen3-Embedding-0.6B", embedding_text: "[0.8,0.6,0,0]" },
        ];
      }
      if (query.includes("memory_chunk_embeddings")) {
        return [
          {
            page_key: "contacts/maya.md",
            document_id: "doc_maya",
            title: "Maya Lin",
            heading_path: ["Role"],
            content: "Explicitly linked sponsor for Atlas.",
            score: 0.95,
          },
          {
            page_key: "decisions/adr-002.md",
            document_id: "doc_adr_002",
            title: "ADR-002 Vector Quantization",
            heading_path: ["Tradeoffs"],
            content:
              "Using halfvec(1024) halves storage footprint with minimal recall loss.",
            score: 0.87,
          },
          {
            page_key: "topics/omlx-tuning.md",
            document_id: "doc_omlx",
            title: "oMLX Memory Tuning",
            heading_path: ["Guardrails"],
            content: "Keep embed batch sizes bounded on 24 GB Apple Silicon.",
            score: 0.79,
          },
          {
            page_key: "topics/unrelated.md",
            document_id: "doc_low",
            title: "Lunch Menu",
            heading_path: [],
            content: "Cafeteria weekly menu.",
            score: 0.12,
          },
        ];
      }
      return [];
    });

    const response = await getRelatedPersonalWikiPages(
      {
        tenant_id: "tenant_acme",
        owner_actor_id: "actor_alice",
        document_id: "doc_atlas",
        exclude_page_keys: ["contacts/maya"],
        limit: 5,
      },
      {
        sql: sqlMock as never,
        loadSubjects: async () => [subject],
      },
    );

    expect(response.mode).toBe("semantic");
    expect(response.source_page_key).toBe("projects/atlas.md");
    expect(response.items.map((item) => item.page_key)).toEqual([
      "decisions/adr-002.md",
      "topics/omlx-tuning.md",
    ]);
    expect(response.items[0]).toMatchObject({
      document_id: "doc_adr_002",
      collection: "decisions",
      similarity: 0.87,
      match_mode: "semantic",
    });
    expect(response.items[0]?.summary).toContain("Tradeoffs:");
  });

  it("falls back to PostgreSQL FTS lexical similarity when embeddings are absent or pgvector is unavailable", async () => {
    const sqlMock = vi.fn(async (parts: TemplateStringsArray) => {
      const query = parts.join("?");
      if (query.includes("AS source_id")) {
        return [
          {
            source_id: "mis_target",
            page_key: "projects/atlas.md",
            title: "Project Atlas",
          },
        ];
      }
      if (query.includes("embedding_text")) {
        throw new Error(
          'relation "memory_index.memory_chunk_embeddings" error',
        );
      }
      if (query.includes("SELECT chunk.content")) {
        return [
          {
            content: "Atlas uses local inference caching and bounded batching.",
          },
        ];
      }
      return [
        {
          page_key: "topics/caching.md",
          document_id: "doc_caching",
          title: "Local Caching",
          heading_path: [],
          content: "Prefix caching and bounded batching for local inference.",
          score: 0.64,
        },
      ];
    });

    const response = await getRelatedPersonalWikiPages(
      {
        tenant_id: "tenant_acme",
        owner_actor_id: "actor_alice",
        page_key: "projects/atlas",
        limit: 5,
      },
      {
        sql: sqlMock as never,
        loadSubjects: async () => [subject],
      },
    );

    expect(response.mode).toBe("lexical");
    expect(response.items).toHaveLength(1);
    expect(response.items[0]).toMatchObject({
      page_key: "topics/caching.md",
      document_id: "doc_caching",
      match_mode: "lexical",
    });
  });

  it("returns unavailable cleanly when target page is not indexed", async () => {
    const sqlMock = vi.fn(async () => []);
    const response = await getRelatedPersonalWikiPages(
      {
        tenant_id: "tenant_acme",
        owner_actor_id: "actor_alice",
        document_id: "doc_missing",
      },
      {
        sql: sqlMock as never,
        loadSubjects: async () => [subject],
      },
    );
    expect(response).toEqual({ mode: "unavailable", items: [] });
  });
});

describe("MemoryChunkIndex incremental Wiki embedding backfill and 24 GB guardrails", () => {
  const servers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.();
    }
  });

  it("backfills missing Wiki chunk embeddings in bounded micro-batches and truncates oversized inputs", async () => {
    const receivedInputs: string[][] = [];
    const mock = await startMockOMLX((req, body, res) => {
      if (req.url === "/v1/embeddings") {
        const inputs = (body.input as string[]) ?? [];
        receivedInputs.push(inputs);
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            data: inputs.map((_, index) => ({
              index,
              embedding: unitVector(4, index),
            })),
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(mock.close);

    const upsertedChunkIds: string[] = [];
    const sqlMock = Object.assign(
      vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const query = parts.join("?");
        if (query.includes("NOT EXISTS")) {
          return [
            {
              source_id: "mis_1",
              chunk_id: "chunk_1",
              tenant_id: "tenant_acme",
              owner_id: "actor_alice",
              agent_id: "agent_1",
              content_sha256: "a".repeat(64),
              title: "Custom Decision",
              heading_path: ["Decisions"],
              content: "x".repeat(5_000),
            },
            {
              source_id: "mis_2",
              chunk_id: "chunk_2",
              tenant_id: "tenant_acme",
              owner_id: "actor_alice",
              agent_id: "agent_1",
              content_sha256: "b".repeat(64),
              title: "Project Atlas",
              heading_path: [],
              content: "Atlas launch notes.",
            },
            {
              source_id: "mis_3",
              chunk_id: "chunk_3",
              tenant_id: "tenant_acme",
              owner_id: "actor_alice",
              agent_id: "agent_1",
              content_sha256: "c".repeat(64),
              title: "Topic Cache",
              heading_path: [],
              content: "Cache warmup settings.",
            },
          ];
        }
        if (
          query.includes("INSERT INTO memory_index.memory_chunk_embeddings")
        ) {
          upsertedChunkIds.push(String(values[1]));
          return [];
        }
        return [];
      }),
      {
        begin: vi.fn(),
        unsafe: vi.fn(),
        json: vi.fn((value: unknown) => value),
      },
    );

    const client = new LocalRetrievalClient({
      enabled: true,
      baseUrl: mock.url,
      embeddingDimensions: 4,
      maxBatchSize: 2,
      maxInputChars: 256,
    });
    const index = new MemoryChunkIndex({
      dataRoot: "/tmp/wiki-backfill-test",
      sql: sqlMock as never,
      localRetrieval: client,
    });
    try {
      const result = await index.backfillMissingEmbeddings({
        originKinds: ["wiki"],
        batchSize: 2,
        maxChunks: 10,
      });
      expect(result).toEqual({ embedded: 3, scanned: 3, skipped: false });
      expect(receivedInputs.map((batch) => batch.length)).toEqual([2, 1]);
      expect(receivedInputs[0]![0]!.length).toBeLessThanOrEqual(256);
      expect(upsertedChunkIds).toEqual(["chunk_1", "chunk_2", "chunk_3"]);
    } finally {
      await index.close();
    }
  });

  it("yields background backfill without tripping circuit breaker when interactive search is in flight", async () => {
    let releaseInteractive!: () => void;
    const interactiveStarted = new Promise<void>((resolve) => {
      releaseInteractive = resolve;
    });
    let allowFinish!: () => void;
    const finishInteractive = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });

    let calls = 0;
    const mock = await startMockOMLX(async (req, body, res) => {
      calls += 1;
      if (req.url === "/v1/embeddings") {
        releaseInteractive();
        await finishInteractive;
        const inputs = (body.input as string[]) ?? [];
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            data: inputs.map((_, index) => ({
              index,
              embedding: unitVector(4, 0),
            })),
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(mock.close);

    const client = new LocalRetrievalClient({
      enabled: true,
      baseUrl: mock.url,
      embeddingDimensions: 4,
      circuitBreakerThreshold: 1,
    });
    expect(client.getStats()).toMatchObject({
      maxBatchSize: DEFAULT_LOCAL_EMBED_BATCH_SIZE,
      maxInputChars: DEFAULT_LOCAL_EMBED_MAX_INPUT_CHARS,
      maxRerankDocChars: DEFAULT_LOCAL_RERANK_MAX_DOC_CHARS,
    });

    const interactivePromise = client.embedQuery("interactive query", {
      priority: "interactive",
    });
    await interactiveStarted;

    // Background call yields immediately while interactive request is in flight.
    const backgroundResult = await client.embedTexts(["background chunk"], {
      priority: "background",
    });
    expect(backgroundResult).toBeNull();
    expect(client.isCircuitOpen()).toBe(false);
    expect(calls).toBe(1);

    allowFinish();
    await expect(interactivePromise).resolves.toEqual([1, 0, 0, 0]);
  });
});

describe("Memory server Wiki search and related routes", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      roots
        .splice(0)
        .map((root) => fs.rm(root, { force: true, recursive: true })),
    );
  });

  it("authenticates and validates /internal/v1/wiki/search and /internal/v1/wiki/related", async () => {
    const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-srv-"));
    roots.push(dataRoot);
    const searchWiki = vi.fn().mockResolvedValue({
      mode: "hybrid" as const,
      reranked: true,
      latency_ms: 18,
      items: [
        {
          page_key: "projects/atlas.md",
          document_id: "doc_atlas",
          collection: "projects",
          title: "Project Atlas",
          snippet: "Local semantic hit",
          score: 0.92,
          match_source: "hybrid" as const,
        },
      ],
    });
    const relatedWikiPages = vi.fn().mockResolvedValue({
      mode: "semantic" as const,
      source_page_key: "projects/atlas.md",
      items: [
        {
          page_key: "decisions/adr-001.md",
          document_id: "doc_adr",
          collection: "decisions",
          title: "ADR-001",
          summary: "Shared architecture context",
          similarity: 0.86,
          match_mode: "semantic" as const,
        },
      ],
    });

    const server = await startMemoryServer({
      dataRoot,
      host: "127.0.0.1",
      port: 0,
      scheduler: new MemoryScheduler(schedule, async () => undefined),
      serviceToken: "memory-token",
      searchWiki,
      relatedWikiPages,
    });
    const authHeaders = {
      authorization: "Bearer memory-token",
      "content-type": "application/json",
    };
    try {
      expect(
        (
          await fetch(`${server.url}/internal/v1/wiki/search`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tenant_id: "tenant_acme",
              owner_actor_id: "actor_alice",
              query: "atlas",
            }),
          })
        ).status,
      ).toBe(401);

      expect(
        (
          await fetch(`${server.url}/internal/v1/wiki/search`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              tenant_id: "tenant_acme",
              owner_actor_id: "actor_alice",
              query: "   ",
            }),
          })
        ).status,
      ).toBe(400);

      const searchRes = await fetch(`${server.url}/internal/v1/wiki/search`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          tenant_id: "tenant_acme",
          owner_actor_id: "actor_alice",
          query: "atlas",
          collection: "projects",
          limit: 10,
        }),
      });
      expect(searchRes.status).toBe(200);
      await expect(searchRes.json()).resolves.toMatchObject({
        mode: "hybrid",
        reranked: true,
        items: [{ page_key: "projects/atlas.md" }],
      });

      expect(
        (
          await fetch(`${server.url}/internal/v1/wiki/related`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              tenant_id: "tenant_acme",
              owner_actor_id: "actor_alice",
            }),
          })
        ).status,
      ).toBe(400);

      const relatedRes = await fetch(`${server.url}/internal/v1/wiki/related`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          tenant_id: "tenant_acme",
          owner_actor_id: "actor_alice",
          document_id: "doc_atlas",
          exclude_page_keys: ["contacts/maya"],
          limit: 5,
        }),
      });
      expect(relatedRes.status).toBe(200);
      await expect(relatedRes.json()).resolves.toMatchObject({
        mode: "semantic",
        items: [{ page_key: "decisions/adr-001.md" }],
      });
    } finally {
      await server.close();
    }
  });
});
