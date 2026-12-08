import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MemoryChunkIndex,
  type ChunkCandidateRow,
} from "../../src/memory/chunk-index.js";
import {
  createLocalRetrievalClientFromEnvironment,
  DEFAULT_LOCAL_EMBED_TIMEOUT_MS,
  DEFAULT_LOCAL_EMBEDDING_DIMENSIONS,
  DEFAULT_LOCAL_QUERY_EMBED_TIMEOUT_MS,
  DEFAULT_LOCAL_RERANK_TIMEOUT_MS,
  formatHalfvecLiteral,
  LocalRetrievalClient,
} from "../../src/memory/local-retrieval-client.js";
import { memoryLogger } from "../../src/memory/run-telemetry.js";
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

  it("uses relaxed 24GB default timeouts (10s batch embed, 4s query embed / rerank) with env override", () => {
    expect(DEFAULT_LOCAL_EMBED_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_LOCAL_QUERY_EMBED_TIMEOUT_MS).toBe(4_000);
    expect(DEFAULT_LOCAL_RERANK_TIMEOUT_MS).toBe(4_000);

    const defaults = createLocalRetrievalClientFromEnvironment({
      MEMORY_LOCAL_RETRIEVAL_ENABLED: "true",
      MEMORY_LOCAL_RETRIEVAL_BASE_URL: "http://127.0.0.1:8000",
    });
    expect(defaults?.getStats()).toMatchObject({
      embedTimeoutMs: 10_000,
      queryEmbedTimeoutMs: 4_000,
      rerankTimeoutMs: 4_000,
    });

    const overridden = createLocalRetrievalClientFromEnvironment({
      MEMORY_LOCAL_RETRIEVAL_ENABLED: "true",
      MEMORY_LOCAL_RETRIEVAL_BASE_URL: "http://127.0.0.1:8000",
      MEMORY_LOCAL_RETRIEVAL_TIMEOUT_MS: "2500",
    });
    expect(overridden?.getStats()).toMatchObject({
      embedTimeoutMs: 2_500,
      queryEmbedTimeoutMs: 2_500,
      rerankTimeoutMs: 2_500,
    });
  });

  it("auto-discovers omlx-runtime.json with suffixed models, api_key_file, explicit disable, and cooldown mtime refresh", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "linger-omlx-desc-"));
    try {
      const seenAuth: Array<string | undefined> = [];
      const seenModels: string[] = [];
      const mock = await startMockOMLXServer((req, body, res) => {
        seenAuth.push(req.headers.authorization);
        seenModels.push(typeof body.model === "string" ? body.model : "");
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
          res.end(
            JSON.stringify({
              results: [{ index: 0, relevance_score: 0.91 }],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      servers.push(mock.close);

      const keyFile = path.join(dir, "omlx-api-key");
      writeFileSync(keyFile, "secret-from-file\n", { mode: 0o600 });
      const descPath = path.join(dir, "omlx-runtime.json");

      // Respect explicit false / 0 opt-out even when descriptor path is provided.
      expect(
        createLocalRetrievalClientFromEnvironment({
          MEMORY_LOCAL_RETRIEVAL_ENABLED: "false",
          MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: descPath,
        }),
      ).toBeUndefined();
      expect(
        createLocalRetrievalClientFromEnvironment({
          MEMORY_LOCAL_RETRIEVAL_ENABLED: "0",
          MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: descPath,
        }),
      ).toBeUndefined();

      // Missing descriptor initially -> degrades silently without throwing.
      let nowMs = 1_000;
      const client = new LocalRetrievalClient({
        enabled: true,
        descriptorFile: descPath,
        descriptorRefreshIntervalMs: 5_000,
        embeddingDimensions: 4,
        now: () => nowMs,
      });
      expect(client.enabled).toBe(false);
      expect(client.embeddingEnabled).toBe(false);
      expect(await client.embedQuery("before startup")).toBeNull();

      // Write valid v1 descriptor with api_key_file and suffixed oMLX model IDs.
      writeFileSync(
        descPath,
        JSON.stringify({
          version: 1,
          base_url: mock.url,
          api_key: "",
          api_key_file: keyFile,
          chat_model: "Qwen3.5-9B-MLX-4bit",
          embedding_model: "Qwen3-Embedding-0.6B-8bit",
          rerank_model: "Qwen3-Reranker-0.6B-4bit",
          decision_model: "Qwen3.5-9B-MLX-4bit",
          updated_at: "2026-12-07T00:00:00Z",
        }),
        { mode: 0o600 },
      );

      // Still inside 5s cooldown -> does not hit disk yet.
      nowMs += 1_000;
      expect(client.enabled).toBe(false);

      // Past cooldown -> lazily activates with suffixed model IDs and key file.
      nowMs += 5_000;
      expect(client.enabled).toBe(true);
      expect(client.embeddingModel).toBe("Qwen3-Embedding-0.6B-8bit");
      expect(client.rerankModel).toBe("Qwen3-Reranker-0.6B-4bit");
      expect(await client.embedQuery("hello")).toEqual([0, 1, 0, 0]);
      expect(await client.rerank("hello", ["doc0"])).toEqual([
        { index: 0, score: 0.91 },
      ]);
      expect(seenAuth).toEqual([
        "Bearer secret-from-file",
        "Bearer secret-from-file",
      ]);
      expect(seenModels).toEqual([
        "Qwen3-Embedding-0.6B-8bit",
        "Qwen3-Reranker-0.6B-4bit",
      ]);

      // Rejects non-loopback base_url and corrupt JSON silently on refresh.
      writeFileSync(
        descPath,
        JSON.stringify({
          version: 1,
          base_url: "https://remote.example.com",
          embedding_model: "Qwen3-Embedding-0.6B-8bit",
        }),
      );
      utimesSync(descPath, new Date(nowMs + 10_000), new Date(nowMs + 10_000));
      nowMs += 6_000;
      expect(client.enabled).toBe(false);
      expect(client.baseUrl).toBeUndefined();

      writeFileSync(descPath, "{not-json");
      utimesSync(descPath, new Date(nowMs + 20_000), new Date(nowMs + 20_000));
      nowMs += 6_000;
      expect(client.enabled).toBe(false);

      // Symlinked api_key_file is ignored (no arbitrary file disclosure).
      const linkKey = path.join(dir, "symlink-key");
      symlinkSync(keyFile, linkKey);
      writeFileSync(
        descPath,
        JSON.stringify({
          version: 1,
          base_url: mock.url,
          api_key_file: linkKey,
          embedding_model: "Qwen3-Embedding-0.6B-8bit",
        }),
      );
      utimesSync(descPath, new Date(nowMs + 30_000), new Date(nowMs + 30_000));
      nowMs += 6_000;
      expect(client.enabled).toBe(true);
      expect(client.rerankEnabled).toBe(false);
      seenAuth.length = 0;
      await client.embedQuery("no-symlink-secret");
      expect(seenAuth).toEqual([undefined]);

      // Explicit non-loopback env baseUrl fails closed despite valid descriptor.
      const envBlocked = createLocalRetrievalClientFromEnvironment({
        MEMORY_LOCAL_RETRIEVAL_BASE_URL: "http://127.evil.com:8000",
        MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: descPath,
      });
      expect(envBlocked?.enabled).toBe(false);

      // Removing descriptor file degrades cleanly back to disabled.
      rmSync(descPath);
      nowMs += 6_000;
      expect(client.enabled).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it("caches pgvector unavailability so subsequent searches skip vector SQL and do not spam warnings", async () => {
    let embedCalls = 0;
    const mock = await startMockOMLXServer((req, _body, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/embeddings") {
        embedCalls += 1;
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

    let vectorSqlCalls = 0;
    const sqlMock = Object.assign(
      vi.fn(async (parts: TemplateStringsArray) => {
        const query = parts.join("?");
        if (query.includes("memory_chunk_embeddings")) {
          vectorSqlCalls += 1;
          const err = Object.assign(
            new Error("operator does not exist: real[] <=> halfvec"),
            { code: "42883" },
          );
          throw err;
        }
        return [
          {
            ...candidateRow("chunk-lex-only", "source-1", 1.0),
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

    const logSpy = vi.spyOn(memoryLogger(), "log");
    const client = new LocalRetrievalClient({
      enabled: true,
      baseUrl: mock.url,
      embeddingDimensions: 4,
      rerankModel: null,
    });
    const index = new MemoryChunkIndex({
      dataRoot: "/tmp/memory-pgvector-cache-test",
      sql: sqlMock as never,
      localRetrieval: client,
    });
    try {
      const searchInput = {
        agent_id: "agent_1",
        tenant_id: "tenant_1",
        user_artifact_owner_actor_id: "human_1",
        query: "fallback cache test",
      };
      const first = await index.search(searchInput);
      const second = await index.search(searchInput);
      const backfill = await index.backfillMissingEmbeddings({
        agentId: "agent_1",
      });
      expect(first.map((r) => r.chunkId)).toEqual(["chunk-lex-only"]);
      expect(second.map((r) => r.chunkId)).toEqual(["chunk-lex-only"]);
      expect(index.pgvectorUnavailable).toBe(true);
      expect(vectorSqlCalls).toBe(1);
      expect(embedCalls).toBe(1);
      expect(backfill).toEqual({
        embedded: 0,
        scanned: 0,
        skipped: true,
        reason: "disabled",
      });
      const warnCalls = logSpy.mock.calls.filter(
        ([level, event]) =>
          level === "warn" && event === "memory.vector_search_degraded",
      );
      expect(warnCalls).toHaveLength(0);
    } finally {
      logSpy.mockRestore();
      await index.close();
    }
  });

  it("runs bounded low-priority history chunk embedding backfill during syncAgent and stops on failure", async () => {
    const dataRoot = mkdtempSync(path.join(tmpdir(), "linger-sync-backfill-"));
    try {
      let failAfterFirstBatch = false;
      let embedCalls = 0;
      const mock = await startMockOMLXServer((req, body, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/v1/embeddings") {
          embedCalls += 1;
          if (failAfterFirstBatch && embedCalls > 1) {
            res.statusCode = 503;
            res.end();
            return;
          }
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

      const upserted: Array<{ chunkId: string; modelId: string }> = [];
      let backfillLimit: unknown;
      let backfillAgentId: unknown;
      const missingRows = [
        {
          source_id: "src_1",
          chunk_id: "hist_1",
          tenant_id: "t1",
          owner_id: "u1",
          agent_id: "agent_1",
          content_sha256: "a".repeat(64),
          title: "Session 1",
          heading_path: [],
          content: "Earlier session note one.",
        },
        {
          source_id: "src_1",
          chunk_id: "hist_2",
          tenant_id: "t1",
          owner_id: "u1",
          agent_id: "agent_1",
          content_sha256: "b".repeat(64),
          title: "Session 1",
          heading_path: [],
          content: "Earlier session note two.",
        },
        {
          source_id: "src_2",
          chunk_id: "hist_3",
          tenant_id: "t1",
          owner_id: "u1",
          agent_id: "agent_1",
          content_sha256: "c".repeat(64),
          title: "Room note",
          heading_path: ["Decisions"],
          content: "Earlier room note three.",
        },
      ];

      const sqlMock = Object.assign(
        vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
          const query = parts.join("?");
          if (
            query.includes("FROM memory_index.chunks chunk") &&
            query.includes("NOT EXISTS")
          ) {
            backfillAgentId = values[6];
            backfillLimit = values[values.length - 1];
            return missingRows;
          }
          if (
            query.includes("INSERT INTO memory_index.memory_chunk_embeddings")
          ) {
            upserted.push({
              chunkId: String(values[1]),
              modelId: String(values[6]),
            });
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
        embeddingModel: "Qwen3-Embedding-0.6B-8bit",
        embeddingDimensions: 4,
        maxBatchSize: 2,
      });
      const index = new MemoryChunkIndex({
        dataRoot,
        sql: sqlMock as never,
        localRetrieval: client,
      });
      try {
        const res = await index.syncAgent("agent_1");
        expect(res).toEqual({ indexed: 0, retired: 0, skipped: 0 });
        expect(backfillAgentId).toBe("agent_1");
        expect(backfillLimit).toBe(64);
        expect(upserted).toEqual([
          { chunkId: "hist_1", modelId: "Qwen3-Embedding-0.6B-8bit" },
          { chunkId: "hist_2", modelId: "Qwen3-Embedding-0.6B-8bit" },
          { chunkId: "hist_3", modelId: "Qwen3-Embedding-0.6B-8bit" },
        ]);

        // Second sync where batch #2 fails stops immediately without failing syncAgent.
        upserted.length = 0;
        embedCalls = 0;
        failAfterFirstBatch = true;
        await expect(index.syncAgent("agent_1")).resolves.toEqual({
          indexed: 0,
          retired: 0,
          skipped: 0,
        });
        expect(upserted.map((item) => item.chunkId)).toEqual([
          "hist_1",
          "hist_2",
        ]);
      } finally {
        await index.close();
      }
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
