import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MemoryChunkIndex,
  type ChunkCandidateRow,
} from "../../src/memory/chunk-index.js";
import {
  createLocalRetrievalClientFromEnvironment,
  DEFAULT_LOCAL_EMBEDDING_DIMENSIONS,
  formatHalfvecLiteral,
  LocalRetrievalClient,
} from "../../src/memory/local-retrieval-client.js";
import { wikiPageRawSource } from "../../src/memory/search/source-store.js";

function unitVector(
  dims = DEFAULT_LOCAL_EMBEDDING_DIMENSIONS,
  hotIdx = 0,
): number[] {
  const vec = new Array<number>(dims).fill(0);
  vec[hotIdx % dims] = 1;
  return vec;
}

function candidateRow(
  chunkId: string,
  documentId: string,
  score: number,
  lineStart = 1,
): ChunkCandidateRow {
  return {
    chunk_id: chunkId,
    chunk_no: lineStart,
    document_id: documentId,
    heading_path: ["Section"],
    line_start: lineStart,
    line_end: lineStart + 2,
    score,
  };
}

async function startMockOMLXServer(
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

describe("LocalRetrievalClient", () => {
  const servers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const close = servers.pop();
      await close?.();
    }
  });

  it("batches /v1/embeddings calls, enforces X-oMLX-Cache-Store: off, and reorders shuffled indices", async () => {
    const batchSizes: number[] = [];
    const cacheHeaders: Array<string | undefined> = [];

    const mock = await startMockOMLXServer((req, body, res) => {
      cacheHeaders.push(
        req.headers["x-omlx-cache-store"] as string | undefined,
      );
      if (req.url === "/v1/embeddings") {
        const inputs = (body.input as string[]) ?? [];
        batchSizes.push(inputs.length);
        // Return items in reverse order to verify index alignment.
        const data = inputs
          .map((_, idx) => ({
            index: idx,
            embedding: unitVector(4, idx),
          }))
          .reverse();
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ data }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(mock.close);

    const client = new LocalRetrievalClient({
      enabled: true,
      baseUrl: `${mock.url}/v1`,
      embeddingModel: "Qwen3-Embedding-0.6B",
      embeddingDimensions: 4,
      maxBatchSize: 2,
    });

    const vectors = await client.embedTexts(["a", "b", "c", "d", "e"]);
    expect(batchSizes).toEqual([2, 2, 1]);
    expect(cacheHeaders).toEqual(["off", "off", "off"]);
    expect(vectors).toHaveLength(5);
    expect(vectors?.[0]).toEqual([1, 0, 0, 0]);
    expect(vectors?.[1]).toEqual([0, 1, 0, 0]);
    expect(vectors?.[4]).toEqual([1, 0, 0, 0]);
    expect(formatHalfvecLiteral(vectors![0]!)).toBe("[1,0,0,0]");
  });

  it("calls /v1/rerank and sorts results descending by relevance score", async () => {
    const mock = await startMockOMLXServer((req, body, res) => {
      if (req.url === "/v1/rerank") {
        expect(body.model).toBe("Qwen3-Reranker-0.6B");
        expect(body.top_n).toBe(2);
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            results: [
              { index: 0, relevance_score: 0.22 },
              { index: 2, relevance_score: 0.94 },
              { index: 1, relevance_score: 0.61 },
            ],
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
      rerankModel: "Qwen3-Reranker-0.6B",
    });

    const ranked = await client.rerank("budget", ["doc0", "doc1", "doc2"], 2);
    expect(ranked).toEqual([
      { index: 2, score: 0.94 },
      { index: 1, score: 0.61 },
    ]);
  });

  it("rejects non-loopback endpoints by default and respects environment toggle", () => {
    const remote = new LocalRetrievalClient({
      enabled: true,
      baseUrl: "https://api.example.com/v1",
    });
    expect(remote.enabled).toBe(false);

    expect(createLocalRetrievalClientFromEnvironment({})).toBeUndefined();
    expect(
      createLocalRetrievalClientFromEnvironment({
        MEMORY_LOCAL_RETRIEVAL_ENABLED: "false",
        MEMORY_LOCAL_RETRIEVAL_BASE_URL: "http://127.0.0.1:8000",
      }),
    ).toBeUndefined();

    const envClient = createLocalRetrievalClientFromEnvironment({
      MEMORY_LOCAL_RETRIEVAL_ENABLED: "true",
      MEMORY_LOCAL_RETRIEVAL_BASE_URL: "http://127.0.0.1:8000",
      MEMORY_LOCAL_RERANK_MODEL: "off",
    });
    expect(envClient?.embeddingEnabled).toBe(true);
    expect(envClient?.rerankEnabled).toBe(false);
  });

  it("opens circuit breaker on repeated timeouts and recovers after cooldown", async () => {
    let calls = 0;
    let shouldHang = true;
    const mock = await startMockOMLXServer(async (req, _body, res) => {
      calls += 1;
      if (shouldHang) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      if (!res.writableEnded) {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            data: [{ index: 0, embedding: unitVector(4, 1) }],
          }),
        );
      }
    });
    servers.push(mock.close);

    let nowMs = 1_000;
    const client = new LocalRetrievalClient({
      enabled: true,
      baseUrl: mock.url,
      embeddingDimensions: 4,
      embedTimeoutMs: 60,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 10_000,
      now: () => nowMs,
    });

    // Two timeouts trip the breaker.
    expect(await client.embedQuery("first")).toBeNull();
    expect(await client.embedQuery("second")).toBeNull();
    expect(client.isCircuitOpen()).toBe(true);
    expect(calls).toBe(2);

    // While open, no HTTP request is sent.
    expect(await client.embedQuery("short-circuited")).toBeNull();
    expect(calls).toBe(2);

    // After cooldown expires and server responds quickly, client recovers.
    shouldHang = false;
    nowMs += 11_000;
    const recovered = await client.embedQuery("recovered");
    expect(recovered).toEqual([0, 1, 0, 0]);
    expect(client.isCircuitOpen()).toBe(false);
  });

  it("blocks 127.evil.com SSRF, cloud metadata hosts even with allowRemoteHost, HTTP 307 redirects, and oversized response payloads", async () => {
    for (const maliciousUrl of [
      "http://127.evil.com:8000",
      "http://127.0.0.1.nip.io:8000",
      "http://127.256.0.1:8000",
      "http://169.254.169.254:80",
      "http://0.0.0.0:8000",
    ]) {
      const c = new LocalRetrievalClient({
        enabled: true,
        baseUrl: maliciousUrl,
      });
      expect(c.enabled, maliciousUrl).toBe(false);
      expect(c.baseUrl, maliciousUrl).toBeUndefined();
    }

    for (const metadataUrl of [
      "http://169.254.169.254/latest/meta-data",
      "http://metadata.google.internal/computeMetadata/v1",
      "http://[fd00:ec2::254]/latest/meta-data",
      "http://[fe80::1]:8000",
      "http://0.0.0.0:8000",
    ]) {
      const c = new LocalRetrievalClient({
        enabled: true,
        baseUrl: metadataUrl,
        allowRemoteHost: true,
      });
      expect(c.enabled, metadataUrl).toBe(false);
      expect(c.baseUrl, metadataUrl).toBeUndefined();
    }

    // Refuses HTTP 307 redirect without following Location.
    let targetHit = false;
    const targetSrv = await startMockOMLXServer((_req, _body, res) => {
      targetHit = true;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({ data: [{ index: 0, embedding: unitVector(4, 0) }] }),
      );
    });
    servers.push(targetSrv.close);

    const redirectSrv = await startMockOMLXServer((_req, _body, res) => {
      res.statusCode = 307;
      res.setHeader("Location", `${targetSrv.url}/v1/embeddings`);
      res.end();
    });
    servers.push(redirectSrv.close);

    const redirectClient = new LocalRetrievalClient({
      enabled: true,
      baseUrl: redirectSrv.url,
      embeddingDimensions: 4,
    });
    expect(await redirectClient.embedQuery("secret note")).toBeNull();
    expect(targetHit).toBe(false);

    // Rejects responses declaring > 8 MiB Content-Length cleanly.
    const hugeClient = new LocalRetrievalClient({
      enabled: true,
      baseUrl: "http://127.0.0.1:8000",
      embeddingDimensions: 4,
      fetch: vi.fn(
        async () =>
          new Response('{"data":[]}', {
            status: 200,
            headers: {
              "content-type": "application/json",
              "content-length": String(9 * 1024 * 1024),
            },
          }),
      ),
    });
    expect(await hugeClient.embedQuery("oversized")).toBeNull();
  });
});

describe("MemoryChunkIndex hybrid retrieval + graceful degradation", () => {
  const servers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const close = servers.pop();
      await close?.();
    }
  });

  it("fuses lexical + oMLX vector candidates via RRF and applies oMLX reranking", async () => {
    const mock = await startMockOMLXServer((req, body, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/embeddings") {
        const inputs = (body.input as string[]) ?? [];
        res.end(
          JSON.stringify({
            data: inputs.map((_, index) => ({
              index,
              embedding: unitVector(4, 2),
            })),
          }),
        );
        return;
      }
      if (req.url === "/v1/rerank") {
        const docs = (body.documents as string[]) ?? [];
        // Promote whichever passage mentions "semantic hit" to the top.
        const results = docs.map((doc, index) => ({
          index,
          relevance_score: doc.includes("semantic hit")
            ? 0.99
            : 0.35 - index * 0.05,
        }));
        res.end(JSON.stringify({ results }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(mock.close);

    const sqlMock = Object.assign(
      vi.fn(async (parts: TemplateStringsArray) => {
        const query = parts.join("?");
        if (query.includes("memory_chunk_embeddings")) {
          // Semantic branch surfaces chunk-c (missed by keywords) + confirms chunk-b.
          return [
            candidateRow("chunk-c", "source-c", 0.93),
            candidateRow("chunk-b", "source-b", 0.85),
          ];
        }
        if (
          query.includes(
            "SELECT source.document_id, chunk.id AS chunk_id, chunk.content",
          )
        ) {
          return [
            {
              document_id: "source-a",
              chunk_id: "chunk-a",
              content: "Keyword match only",
            },
            {
              document_id: "source-b",
              chunk_id: "chunk-b",
              content: "Lexical and vector overlap",
            },
            {
              document_id: "source-c",
              chunk_id: "chunk-c",
              content: "Pure semantic hit for quarterly forecast",
            },
          ];
        }
        // Lexical branch returns chunk-a then chunk-b.
        return [
          {
            ...candidateRow("chunk-a", "source-a", 1.2),
            title: "",
            matched_terms: 1,
          },
          {
            ...candidateRow("chunk-b", "source-b", 0.9),
            title: "",
            matched_terms: 1,
          },
        ];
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
    });
    const index = new MemoryChunkIndex({
      dataRoot: "/tmp/memory-hybrid-test",
      sql: sqlMock as never,
      localRetrieval: client,
    });
    try {
      const results = await index.search({
        agent_id: "agent_1",
        tenant_id: "tenant_1",
        user_artifact_owner_actor_id: "human_1",
        query: "quarterly revenue projection",
        limit: 3,
      });
      expect(results.map((r) => r.chunkId)).toEqual([
        "chunk-c",
        "chunk-b",
        "chunk-a",
      ]);
      expect(results[0]?.score).toBe(0.99);
    } finally {
      await index.close();
    }
  });

  it("degrades silently to pure lexical retrieval when oMLX is offline or times out", async () => {
    const slowMock = await startMockOMLXServer(async (_req, _body, res) => {
      await new Promise((resolve) => setTimeout(resolve, 350));
      if (!res.writableEnded) {
        res.statusCode = 503;
        res.end();
      }
    });
    servers.push(slowMock.close);

    const sqlMock = Object.assign(
      vi.fn(async (parts: TemplateStringsArray) => {
        const query = parts.join("?");
        if (query.includes("memory_chunk_embeddings")) {
          throw new Error("vector SQL should not run when embedding timed out");
        }
        return [
          {
            ...candidateRow("chunk-lex-1", "source-1", 1.5),
            title: "",
            matched_terms: 1,
          },
          {
            ...candidateRow("chunk-lex-2", "source-2", 0.7),
            title: "",
            matched_terms: 1,
          },
        ];
      }),
      {
        begin: vi.fn(),
        unsafe: vi.fn(),
        json: vi.fn((value: unknown) => value),
      },
    );

    const client = new LocalRetrievalClient({
      enabled: true,
      baseUrl: slowMock.url,
      embeddingDimensions: 4,
      embedTimeoutMs: 60,
      rerankTimeoutMs: 60,
    });
    const index = new MemoryChunkIndex({
      dataRoot: "/tmp/memory-fallback-test",
      sql: sqlMock as never,
      localRetrieval: client,
    });
    try {
      const results = await index.search({
        agent_id: "agent_1",
        tenant_id: "tenant_1",
        user_artifact_owner_actor_id: "human_1",
        query: "Cobalt release",
      });
      expect(results.map((r) => r.chunkId)).toEqual([
        "chunk-lex-1",
        "chunk-lex-2",
      ]);
    } finally {
      await index.close();
    }
  });

  it("degrades cleanly when PostgreSQL lacks pgvector or memory_chunk_embeddings", async () => {
    const mock = await startMockOMLXServer((req, _body, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/embeddings") {
        res.end(
          JSON.stringify({
            data: [{ index: 0, embedding: unitVector(4, 0) }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(mock.close);

    const sqlMock = Object.assign(
      vi.fn(async (parts: TemplateStringsArray) => {
        const query = parts.join("?");
        if (query.includes("memory_chunk_embeddings")) {
          throw new Error('type "halfvec" does not exist');
        }
        return [
          {
            ...candidateRow("chunk-only-lex", "source-1", 1.0),
            title: "",
            matched_terms: 1,
          },
        ];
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
      rerankModel: null,
    });
    const index = new MemoryChunkIndex({
      dataRoot: "/tmp/memory-no-pgvector-test",
      sql: sqlMock as never,
      localRetrieval: client,
    });
    try {
      const results = await index.search({
        agent_id: "agent_1",
        tenant_id: "tenant_1",
        user_artifact_owner_actor_id: "human_1",
        query: "fallback test",
      });
      expect(results.map((r) => r.chunkId)).toEqual(["chunk-only-lex"]);
    } finally {
      await index.close();
    }
  });

  it("persists chunk embeddings after commit and never fails indexing when oMLX is offline", async () => {
    const embeddingUpserts: string[] = [];
    const mock = await startMockOMLXServer((req, body, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/embeddings") {
        const inputs = (body.input as string[]) ?? [];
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

    const markdown =
      "# Local Hybrid Retrieval\n\nIndexed via oMLX embedding model.\n";
    const source = wikiPageRawSource({
      identity: {
        agent_id: "agent_1",
        tenant_id: "tenant_1",
        user_artifact_owner_actor_id: "human_1",
      },
      pageKey: "topics/hybrid.md",
      title: "Local Hybrid Retrieval",
      documentId: "document_hybrid",
      documentVersionId: "version_hybrid",
      publishedAt: "2026-12-05T00:00:00.000Z",
      revision: "rev_1",
      markdown,
    });

    const txSql = Object.assign(
      vi.fn(async (parts: TemplateStringsArray) => {
        const query = parts.join("?");
        if (query.includes("UPDATE memory_index.sources"))
          return [{ id: "mis_1" }];
        if (
          query.includes("SELECT content FROM memory_index.source_versions")
        ) {
          return [{ content: markdown }];
        }
        return [];
      }),
      { json: vi.fn((value: unknown) => value) },
    );

    const sqlMock = Object.assign(
      vi.fn(async (parts: TemplateStringsArray) => {
        const query = parts.join("?");
        if (
          query.includes("INSERT INTO memory_index.memory_chunk_embeddings")
        ) {
          embeddingUpserts.push(query);
        }
        return [];
      }),
      {
        begin: vi.fn(async (fn: (sql: typeof txSql) => Promise<boolean>) =>
          fn(txSql),
        ),
        unsafe: vi.fn(),
        json: vi.fn((value: unknown) => value),
      },
    );

    const onlineClient = new LocalRetrievalClient({
      enabled: true,
      baseUrl: mock.url,
      embeddingDimensions: 4,
    });
    const index = new MemoryChunkIndex({
      dataRoot: "/tmp/memory-embed-write",
      sql: sqlMock as never,
      localRetrieval: onlineClient,
    });
    try {
      const committed = await index.indexDatabaseSource(source, markdown);
      expect(committed).toBe(true);
      expect(embeddingUpserts.length).toBeGreaterThan(0);
    } finally {
      await index.close();
    }

    // Now close mock server -> indexing must still succeed cleanly with zero errors.
    await mock.close();
    servers.pop();
    const offlineIndex = new MemoryChunkIndex({
      dataRoot: "/tmp/memory-embed-offline",
      sql: sqlMock as never,
      localRetrieval: onlineClient,
    });
    try {
      await expect(
        offlineIndex.indexDatabaseSource(source, markdown),
      ).resolves.toBe(true);
    } finally {
      await offlineIndex.close();
    }
  });
});
