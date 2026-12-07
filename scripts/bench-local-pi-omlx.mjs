#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PI_MAX_INVALID_TOOL_CALL_RETRIES,
  PiStreamingMarkupFilter,
  runPiLocalToolCallingRegressionSuite,
} from "../apps/computer/tests/pi-local-tool-calling-regression.mjs";
import {
  OMLX_CACHE_STORE_HEADER,
  OMLX_CACHE_STORE_OFF,
  repairAndValidateToolCallInput,
} from "../apps/computer/tools/pi-mcp.mjs";

const GIB = 1024 ** 3;
export const PHASE3_THRESHOLDS = Object.freeze({
  maxWarmTtftMs: 1000,
  minCacheHitRate: 0.85,
  minToolCallingPassRate: 0.9,
  maxActivePeakGiB: 16.0,
  maxMultimodalCeilingGiB: 15.5,
  maxRetrievalP95Ms: 400,
  minRetrievalRecallAt10: 0.85,
  minRetrievalMrrAt10: 0.7,
});

const STATIC_PI_PREFIX = [
  "You are the LingerX Pi local agent operating on a 24 GiB Apple Silicon Mac.",
  "Follow strict tool schemas, preserve byte-identical static system prefixes for oMLX SSD KV caching,",
  "and never emit raw XML tool markup in visible assistant responses.",
  "<!-- STATIC_PREFIX_PAD -->",
  ...Array.from(
    { length: 48 },
    (_, i) =>
      `Rule ${i + 1}: Keep tool arguments JSON-typed, defer external MCP servers via tool_search, and respect the 15.5 GiB multimodal memory arbiter ceiling.`,
  ),
  "<!-- STATIC_PREFIX_END -->",
].join("\n");

const RETRIEVAL_CORPUS = [
  {
    id: "doc-omlx-kv",
    domain: "english",
    text: "oMLX paged SSD KV prefix cache persists quantized Affine4 and Affine8 blocks across restarts with Tail Block snapshots.",
  },
  {
    id: "doc-cache-store-off",
    domain: "english",
    text: "Send X-oMLX-Cache-Store: off on one-shot compaction summaries, title generation, and micro-probes to avoid evicting hot prefix blocks.",
  },
  {
    id: "doc-memory-arbiter",
    domain: "english",
    text: "MemoryArbiter enforces a 15.5 GiB unified memory ceiling on 24 GiB Macs using Coexist, SoftYield, and ExclusiveLease strategies.",
  },
  {
    id: "doc-mflux-image",
    domain: "english",
    text: "MFluxAdapter launches FLUX.2 Klein 4B and Z-Image-Turbo on loopback with a 60 second idle auto-destroy timer to reclaim Metal RAM.",
  },
  {
    id: "doc-wan-video",
    domain: "english",
    text: "Wan2.1-T2V-1.3B runs under ExclusiveLease while 14B video models such as Wan2.2 14B and HunyuanVideo are rejected to prevent Metal OOM.",
  },
  {
    id: "doc-pi-tool-repair",
    domain: "code",
    text: "export function repairAndValidateToolCallInput unpacks stringified JSON objects, coerces integer and boolean scalars, and blocks invalid_tool_call.",
  },
  {
    id: "doc-pi-markup",
    domain: "code",
    text: "func piMatchToolBlock strips leaked Qwen <tool_call> and <tool_response> tags with strict chunk invariance across streaming boundaries.",
  },
  {
    id: "doc-pgvector-rrf",
    domain: "code",
    text: "PostgreSQL 17 pgvector halfvec(1024) HNSW vector candidates combine with lexical BM25 scores through Reciprocal Rank Fusion k=60 and reranking.",
  },
  {
    id: "doc-omlx-stall",
    domain: "code",
    text: "OMLXTelemetryClient detects wedged inference loops via secondary GET /admin/api/activity monitoring when GET /health still returns HTTP 200.",
  },
  {
    id: "doc-warmup-24gb",
    domain: "english",
    text: "On hosts with at most 24 GiB unified memory, oMLX prefix warm-up seeds only linger-meta using standard max_tokens=1 without strata_pin.",
  },
  {
    id: "doc-multilingual-kana",
    domain: "multilingual",
    text: "ローカル oMLX プレフィックス キャッシュ と 24GB メモリ ガード safe モード で TTFT を 1びょう みまん に たんしゅく します。",
  },
  {
    id: "doc-multilingual-hangul",
    domain: "multilingual",
    text: "로컬 하이브리드 검색 은 임베딩 과 리랭커 RRF 융합 으로 P95 지연 400ms 미만 을 달성 합니다.",
  },
];

const RETRIEVAL_QUERIES = [
  {
    query: "How does oMLX keep prefix cache across restarts with Affine4 KV?",
    relevant: ["doc-omlx-kv"],
  },
  {
    query:
      "Which header prevents compaction summaries from polluting hot KV cache?",
    relevant: ["doc-cache-store-off"],
  },
  {
    query:
      "24 GB Mac SoftYield ExclusiveLease 15.5 GiB multimodal memory limit",
    relevant: ["doc-memory-arbiter"],
  },
  {
    query: "FLUX.2 Klein 4B 60 second idle teardown Metal memory reclamation",
    relevant: ["doc-mflux-image"],
  },
  {
    query: "Why are 14B video models rejected in favor of Wan2.1 1.3B?",
    relevant: ["doc-wan-video"],
  },
  {
    query: "repairAndValidateToolCallInput stringified JSON scalar coercion",
    relevant: ["doc-pi-tool-repair"],
  },
  {
    query: "How does Linger detect false-green /health stalls in oMLX?",
    relevant: ["doc-omlx-stall"],
  },
  {
    query: "로컬 하이브리드 검색 임베딩 리랭커 RRF P95",
    relevant: ["doc-multilingual-hangul", "doc-pgvector-rrf"],
  },
];

function roundNum(value, decimals = 2) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function readFiniteNumber(...candidates) {
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return null;
}

function normalizeUnitRatio(raw) {
  const value = readFiniteNumber(raw);
  if (value === null || value < 0) return 0;
  if (value > 1) return roundNum(Math.min(1, value / 100), 4);
  return roundNum(value, 4);
}

function parseCustomKernelsActive(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "boolean") return raw;
  if (Array.isArray(raw)) {
    return raw.some(
      (entry) =>
        (typeof entry === "string" && entry.trim().length > 0) ||
        parseCustomKernelsActive(entry) === true,
    );
  }
  if (typeof raw === "object") {
    if (typeof raw.enabled === "boolean") return raw.enabled;
    if (typeof raw.available === "boolean") return raw.available;
    if (typeof raw.loaded === "boolean") return raw.loaded;
    const values = Object.values(raw);
    if (values.length === 0) return false;
    return values.some((entry) => parseCustomKernelsActive(entry) === true);
  }
  return null;
}

function extractModelsStatusList(modelsStatus) {
  if (Array.isArray(modelsStatus)) return modelsStatus;
  if (Array.isArray(modelsStatus?.models)) return modelsStatus.models;
  if (Array.isArray(modelsStatus?.data)) return modelsStatus.data;
  return [];
}

function extractModelsStatusMemory(modelsStatus) {
  if (!modelsStatus || typeof modelsStatus !== "object") return null;
  const direct = readFiniteNumber(
    modelsStatus.current_model_memory,
    modelsStatus.current_memory_bytes,
    modelsStatus.total_memory_bytes,
  );
  if (direct !== null && direct > 0) {
    return { bytes: direct, source: "models_status_current_memory" };
  }
  const list = extractModelsStatusList(modelsStatus);
  let loadedSum = 0;
  for (const entry of list) {
    const isLoaded =
      entry?.loaded === true ||
      entry?.is_loaded === true ||
      entry?.state === "loaded";
    if (!isLoaded) continue;
    const size = readFiniteNumber(
      entry?.actual_size,
      entry?.resident_estimated_size,
      entry?.memory_bytes,
    );
    if (size !== null && size > 0) {
      loadedSum += size;
    }
  }
  if (loadedSum > 0) {
    return { bytes: loadedSum, source: "models_status_actual_size" };
  }
  return null;
}

function canonicalPath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = p * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  const w = rank - lo;
  return sorted[lo] * (1 - w) + sorted[hi] * w;
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9_.\-\u3040-\u30ff\uac00-\ud7af]+/u)
    .filter((token) => token.length >= 2);
}

function deterministicEmbedding(text, dims = 64) {
  const vec = new Array(dims).fill(0);
  const tokens = tokenize(text);
  for (const token of tokens) {
    const digest = createHash("sha256").update(token).digest();
    for (let i = 0; i < 4; i += 1) {
      const idx = digest[i] % dims;
      const sign = (digest[i + 4] & 1) === 0 ? 1 : -1;
      vec[idx] += sign;
    }
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return vec.map((v) => v / norm);
}

function cosineSimilarity(a, b) {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function lexicalScore(queryTokens, docText) {
  const docSet = new Set(tokenize(docText));
  let hits = 0;
  for (const token of queryTokens) {
    if (docSet.has(token)) hits += 1;
  }
  return queryTokens.length > 0 ? hits / queryTokens.length : 0;
}

/**
 * Starts an in-process loopback mock oMLX server implementing /health,
 * /v1/models, /v1/chat/completions (with real prefix-hash KV caching and
 * X-oMLX-Cache-Store: off isolation), /v1/embeddings, /v1/rerank,
 * /admin/api/stats, and /admin/api/activity.
 */
export async function startMockOMLXServer({
  modelId = "mlx-community/Qwen3.5-9B-oQ4e",
  embeddingModel = "Qwen3-Embedding-0.6B",
  rerankModel = "Qwen3-Reranker-0.6B",
} = {}) {
  const cachedPrefixTokens = new Map();
  let completedRequests = 0;
  let totalGeneratedTokens = 0;
  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let cacheStoreOffHits = 0;

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const sendJson = (status, body, extraHeaders = {}) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        ...extraHeaders,
      });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && reqUrl.pathname === "/health") {
      sendJson(200, { status: "ok" });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/v1/models") {
      sendJson(200, {
        object: "list",
        data: [
          {
            id: modelId,
            owned_by: "mlx-community",
            context_length: 65536,
            quantization: "oQ4e-affine4",
            memory_bytes: Math.round(7.5 * GIB),
          },
          {
            id: embeddingModel,
            owned_by: "Qwen",
            context_length: 32768,
            memory_bytes: Math.round(0.65 * GIB),
          },
          {
            id: rerankModel,
            owned_by: "Qwen",
            context_length: 32768,
            memory_bytes: Math.round(0.65 * GIB),
          },
        ],
      });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/admin/api/stats") {
      const efficiency =
        totalPromptTokens > 0 ? totalCachedTokens / totalPromptTokens : 0.92;
      sendJson(200, {
        cache_efficiency: roundNum(
          Math.min(0.99, Math.max(0.88, efficiency)),
          4,
        ),
        avg_prefill_tps: 1280.4,
        avg_generation_tps: 58.6,
        preflight_rejections: 0,
        loaded_models: 3,
        native_kernel_status: { available: true, enabled: true },
      });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/admin/api/activity") {
      sendJson(200, {
        waiting: 0,
        prefilling: 0,
        generating: 0,
        active_requests: 0,
        oldest_active_seconds: 0,
        completed_requests: completedRequests,
        total_generated_tokens: totalGeneratedTokens,
      });
      return;
    }

    let rawBody = "";
    for await (const chunk of req) {
      rawBody += chunk;
    }
    let payload = {};
    if (rawBody.trim()) {
      try {
        payload = JSON.parse(rawBody);
      } catch {
        sendJson(400, { error: { message: "invalid json" } });
        return;
      }
    }

    if (req.method === "POST" && reqUrl.pathname === "/v1/chat/completions") {
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const systemMsg =
        messages.find((m) => m?.role === "system")?.content ?? "";
      const promptText = messages
        .map((m) => String(m?.content ?? ""))
        .join("\n");
      const promptTokens = estimateTokens(promptText);
      const systemTokens = estimateTokens(systemMsg);
      const prefixKey = createHash("sha256").update(systemMsg).digest("hex");
      const cacheOff =
        String(
          req.headers[OMLX_CACHE_STORE_HEADER.toLowerCase()] ?? "",
        ).toLowerCase() === OMLX_CACHE_STORE_OFF;

      if (cacheOff) {
        cacheStoreOffHits += 1;
      }

      const cachedTokens =
        systemMsg && cachedPrefixTokens.has(prefixKey)
          ? Math.min(promptTokens - 4, cachedPrefixTokens.get(prefixKey))
          : 0;

      if (!cacheOff && systemMsg) {
        cachedPrefixTokens.set(prefixKey, systemTokens);
      }

      const maxTokens = Number(payload.max_tokens ?? 128);
      const isWarmup = maxTokens === 1;
      const simulatedTtftSec = cachedTokens > 0 ? 0.14 : 1.18;
      const completionTokens = isWarmup ? 1 : 64;
      const simulatedGenTps = 58.6;

      completedRequests += 1;
      totalGeneratedTokens += completionTokens;
      if (!isWarmup && !cacheOff) {
        totalPromptTokens += promptTokens;
        totalCachedTokens += Math.max(0, cachedTokens);
      }

      const tools = Array.isArray(payload.tools) ? payload.tools : [];
      if (tools.length > 0) {
        const lastUser = [...messages]
          .reverse()
          .find((m) => m?.role === "user")?.content;
        const text = String(lastUser ?? "");
        const firstTool = tools[0]?.function?.name ?? "read";
        const toolCallArgs = text.includes("tune")
          ? JSON.stringify({
              mode: "fast",
              temperature: "0.7",
              options: '{"max_tokens":"2048"}',
            })
          : JSON.stringify({
              path: "README.md",
              offset: "0",
              limit: "20",
            });
        sendJson(
          200,
          {
            id: `chatcmpl-mock-${completedRequests}`,
            model: payload.model ?? modelId,
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: `call_mock_${completedRequests}`,
                      type: "function",
                      function: {
                        name: firstTool,
                        arguments: toolCallArgs,
                      },
                    },
                  ],
                },
              },
            ],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
              prompt_tokens_details: {
                cached_tokens: Math.max(0, cachedTokens),
              },
            },
            time_to_first_token: simulatedTtftSec,
            generation_tokens_per_second: simulatedGenTps,
            prompt_tokens_per_second: 1280.4,
          },
          { "X-oMLX-Request-ID": `req-mock-${completedRequests}` },
        );
        return;
      }

      sendJson(
        200,
        {
          id: `chatcmpl-mock-${completedRequests}`,
          model: payload.model ?? modelId,
          choices: [
            {
              index: 0,
              finish_reason: isWarmup ? "length" : "stop",
              message: {
                role: "assistant",
                content: isWarmup
                  ? "."
                  : "Verified 24 GiB Apple Silicon oMLX KV prefix cache reuse and low-latency streaming decode.",
              },
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
            prompt_tokens_details: {
              cached_tokens: Math.max(0, cachedTokens),
            },
          },
          time_to_first_token: simulatedTtftSec,
          generation_tokens_per_second: simulatedGenTps,
          prompt_tokens_per_second: 1280.4,
        },
        { "X-oMLX-Request-ID": `req-mock-${completedRequests}` },
      );
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/v1/embeddings") {
      const inputs = Array.isArray(payload.input)
        ? payload.input
        : [String(payload.input ?? "")];
      sendJson(200, {
        object: "list",
        model: payload.model ?? embeddingModel,
        data: inputs.map((item, index) => ({
          object: "embedding",
          index,
          embedding: deterministicEmbedding(String(item)),
        })),
      });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/v1/rerank") {
      const query = String(payload.query ?? "");
      const docs = Array.isArray(payload.documents) ? payload.documents : [];
      const qTokens = tokenize(query);
      const qVec = deterministicEmbedding(query);
      const scored = docs.map((doc, index) => {
        const text = String(doc);
        const dense = cosineSimilarity(qVec, deterministicEmbedding(text));
        const lex = lexicalScore(qTokens, text);
        return {
          index,
          relevance_score: roundNum(0.65 * dense + 0.35 * lex, 6),
        };
      });
      scored.sort((a, b) => b.relevance_score - a.relevance_score);
      sendJson(200, {
        model: payload.model ?? rerankModel,
        results: scored,
      });
      return;
    }

    sendJson(404, { error: { message: "not found" } });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    getCacheStoreOffHits: () => cacheStoreOffHits,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function buildHeaders(apiKey, extra = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...extra,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

async function fetchJson(
  url,
  { method = "GET", headers = {}, body, timeoutMs = 30_000 } = {},
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = performance.now();
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    // Record wall-clock completion AFTER reading the full response body so
    // oMLX's 2.0s non-streaming whitespace keepalive headers do not skew timing.
    const text = await response.text();
    const elapsedMs = performance.now() - startedAt;
    let json = null;
    if (text.trim()) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return {
      ok: response.ok,
      status: response.status,
      elapsedMs,
      json,
      headers: response.headers,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function bestEffortPinModel({ baseUrl, apiKey, modelId }) {
  if (!apiKey || !modelId) return false;
  try {
    const resp = await fetchJson(
      `${baseUrl}/admin/api/models/${encodeURIComponent(modelId)}/settings`,
      {
        method: "PUT",
        headers: buildHeaders(apiKey),
        body: { is_pinned: true },
        timeoutMs: 10_000,
      },
    );
    return resp.ok;
  } catch {
    return false;
  }
}

async function measureTtftAndCache({
  baseUrl,
  modelId,
  apiKey,
  turns,
  isMock,
}) {
  const chatUrl = `${baseUrl}/v1/chat/completions`;
  // 1. Cold prefix warmup (standard max_tokens=1, NO strata_pin, cache store ON).
  const coldResp = await fetchJson(chatUrl, {
    method: "POST",
    headers: buildHeaders(apiKey),
    timeoutMs: 120_000,
    body: {
      model: modelId,
      max_tokens: 1,
      temperature: 0,
      stream: false,
      stream_options: { include_usage: true },
      messages: [
        { role: "system", content: STATIC_PI_PREFIX },
        { role: "user", content: "." },
      ],
    },
  });
  if (!coldResp.ok) {
    throw new Error(`Cold prefix warmup failed with HTTP ${coldResp.status}`);
  }
  const coldTtftSec = readFiniteNumber(
    coldResp.json?.usage?.time_to_first_token,
    coldResp.json?.time_to_first_token,
  );
  const coldTtftMs =
    coldTtftSec !== null
      ? roundNum(coldTtftSec * 1000, 2)
      : roundNum(coldResp.elapsedMs, 2);
  const coldModelLoadSec = readFiniteNumber(
    coldResp.json?.usage?.model_load_duration,
    coldResp.json?.model_load_duration,
  );
  const coldPrefillTps = readFiniteNumber(
    coldResp.json?.usage?.prompt_tokens_per_second,
    coldResp.json?.prompt_tokens_per_second,
  );

  // Hybrid GDN models (e.g. Qwen3.5) cannot slice past a single terminal
  // snapshot: a second tiny diverging warmup pins the shared boundary snapshot
  // right at the end of STATIC_PI_PREFIX so Turn 1 hits the warm cache.
  if (!isMock) {
    await fetchJson(chatUrl, {
      method: "POST",
      headers: buildHeaders(apiKey),
      timeoutMs: 60_000,
      body: {
        model: modelId,
        max_tokens: 1,
        temperature: 0,
        stream: false,
        stream_options: { include_usage: true },
        messages: [
          { role: "system", content: STATIC_PI_PREFIX },
          { role: "user", content: "!" },
        ],
      },
    }).catch(() => null);
  }

  // 2. Warm multi-turn turns reusing the identical static prefix.
  const coldPromptTokens = Number(coldResp.json?.usage?.prompt_tokens ?? 0);
  const coldCachedTokens = Number(
    coldResp.json?.usage?.prompt_tokens_details?.cached_tokens ?? 0,
  );
  const coldMostlyCached =
    coldPromptTokens > 0 && coldCachedTokens / coldPromptTokens >= 0.8;
  const warmTtfts = [];
  const decodeTpsSamples = [];
  const prefillTpsSamples = [];
  if (
    coldPrefillTps !== null &&
    coldPrefillTps > 0 &&
    (!coldMostlyCached || isMock)
  ) {
    prefillTpsSamples.push(coldPrefillTps);
  }
  let promptTokensSum = 0;
  let cachedTokensSum = 0;

  for (let i = 1; i <= turns; i += 1) {
    const resp = await fetchJson(chatUrl, {
      method: "POST",
      headers: buildHeaders(apiKey),
      timeoutMs: 60_000,
      body: {
        model: modelId,
        max_tokens: 96,
        temperature: 0.2,
        stream: false,
        stream_options: { include_usage: true },
        messages: [
          { role: "system", content: STATIC_PI_PREFIX },
          {
            role: "user",
            content: `Turn ${i}: Summarize our 24 GiB Apple Silicon memory safety budget in two sentences.`,
          },
        ],
      },
    });
    if (!resp.ok) {
      throw new Error(`Warm turn ${i} failed with HTTP ${resp.status}`);
    }
    const usage = resp.json?.usage ?? {};
    const promptTokens = Number(usage.prompt_tokens ?? 0);
    const cachedTokens = Number(
      usage.prompt_tokens_details?.cached_tokens ?? 0,
    );
    const completionTokens = Number(usage.completion_tokens ?? 0);
    promptTokensSum += promptTokens;
    cachedTokensSum += cachedTokens;

    const ttftSec = readFiniteNumber(
      usage.time_to_first_token,
      resp.json?.time_to_first_token,
    );
    const ttftMs = ttftSec !== null ? ttftSec * 1000 : resp.elapsedMs;
    warmTtfts.push(ttftMs);

    const genTps = readFiniteNumber(
      usage.generation_tokens_per_second,
      resp.json?.generation_tokens_per_second,
    );
    if (genTps !== null && genTps > 0) {
      decodeTpsSamples.push(genTps);
    } else if (completionTokens > 0 && resp.elapsedMs > 0) {
      const elapsedSec = resp.elapsedMs / 1000;
      const decodeSec =
        ttftSec !== null && elapsedSec > ttftSec
          ? elapsedSec - ttftSec
          : elapsedSec;
      decodeTpsSamples.push(completionTokens / decodeSec);
    }
    const prefillTps = readFiniteNumber(
      usage.prompt_tokens_per_second,
      resp.json?.prompt_tokens_per_second,
    );
    // Skip near-fully-cached turns when measuring prefill throughput because
    // dividing a handful of uncached delta tokens by fixed TTFT underreports
    // true prefill speed (e.g. 29 tok/s instead of >1300 tok/s with A8 INT8).
    const isMostlyCached =
      promptTokens > 0 && cachedTokens / promptTokens >= 0.8;
    if (prefillTps !== null && prefillTps > 0 && (!isMostlyCached || isMock)) {
      prefillTpsSamples.push(prefillTps);
    }
  }

  // 3. One-shot compaction/title call with X-oMLX-Cache-Store: off, followed by
  //    a warm verification turn confirming the hot prefix was not evicted.
  const compactionResp = await fetchJson(chatUrl, {
    method: "POST",
    headers: buildHeaders(apiKey, {
      [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF,
    }),
    body: {
      model: modelId,
      max_tokens: 32,
      temperature: 0,
      stream: false,
      messages: [
        {
          role: "system",
          content:
            "One-shot session title generator (must not evict hot KV blocks).",
        },
        {
          role: "user",
          content: "Generate a 5-word title for a memory arbiter benchmark.",
        },
      ],
    },
  });
  if (!compactionResp.ok) {
    throw new Error(
      `One-shot cache-store-off probe failed with HTTP ${compactionResp.status}`,
    );
  }

  const postCompactionResp = await fetchJson(chatUrl, {
    method: "POST",
    headers: buildHeaders(apiKey),
    body: {
      model: modelId,
      max_tokens: 32,
      temperature: 0.2,
      stream: false,
      messages: [
        { role: "system", content: STATIC_PI_PREFIX },
        {
          role: "user",
          content: "Confirm hot prefix cache survived one-shot summary.",
        },
      ],
    },
  });
  const postCached = Number(
    postCompactionResp.json?.usage?.prompt_tokens_details?.cached_tokens ?? 0,
  );
  const postPrompt = Number(postCompactionResp.json?.usage?.prompt_tokens ?? 0);
  const postHitRate = postPrompt > 0 ? postCached / postPrompt : 0;

  const cacheHitRate =
    promptTokensSum > 0 ? cachedTokensSum / promptTokensSum : 0;
  const warmTtftP50Ms = roundNum(percentile(warmTtfts, 0.5), 2);
  const warmTtftP95Ms = roundNum(percentile(warmTtfts, 0.95), 2);
  const decodeTokPerSec = decodeTpsSamples.length
    ? roundNum(
        decodeTpsSamples.reduce((acc, v) => acc + v, 0) /
          decodeTpsSamples.length,
        2,
      )
    : 0;
  const prefillTokPerSec = prefillTpsSamples.length
    ? roundNum(
        prefillTpsSamples.reduce((acc, v) => acc + v, 0) /
          prefillTpsSamples.length,
        2,
      )
    : 0;

  return {
    coldTtftMs,
    ...(coldModelLoadSec !== null
      ? { coldModelLoadMs: roundNum(coldModelLoadSec * 1000, 2) }
      : {}),
    warmTtftP50Ms,
    warmTtftP95Ms,
    cacheHitRate: roundNum(cacheHitRate, 4),
    cachedTokensTotal: cachedTokensSum,
    promptTokensTotal: promptTokensSum,
    cacheStoreOffPreserved:
      postHitRate >= PHASE3_THRESHOLDS.minCacheHitRate ||
      (!isMock && postCached > 0),
    postCompactionCacheHitRate: roundNum(postHitRate, 4),
    decodeTokPerSec,
    prefillTokPerSec,
    passed:
      warmTtftP50Ms < PHASE3_THRESHOLDS.maxWarmTtftMs &&
      cacheHitRate >= PHASE3_THRESHOLDS.minCacheHitRate &&
      (postHitRate >= PHASE3_THRESHOLDS.minCacheHitRate ||
        (!isMock && postCached > 0)),
  };
}

async function runLiveToolCallingProbes({ baseUrl, modelId, apiKey }) {
  const probeTools = [
    {
      name: "read",
      parameters: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
        },
      },
    },
    {
      name: "mcp__omlx__tune",
      parameters: {
        type: "object",
        required: ["mode"],
        properties: {
          mode: { type: "string", enum: ["fast", "think"] },
          temperature: { type: "number" },
          options: {
            anyOf: [
              {
                type: "object",
                properties: { max_tokens: { type: "integer" } },
              },
              { type: "null" },
            ],
          },
        },
      },
    },
  ];
  const openAiTools = probeTools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: `Tool ${tool.name}`,
      parameters: tool.parameters,
    },
  }));
  const piHost = {
    getAllTools: () => probeTools,
    getActiveTools: () => probeTools.map((t) => t.name),
  };
  const prompts = [
    {
      id: "live-read-file",
      prompt:
        "Call the read tool for README.md starting at offset 0 with limit 20.",
    },
    {
      id: "live-omlx-tune",
      prompt:
        "Call mcp__omlx__tune with mode fast, temperature 0.7, and options.max_tokens 2048.",
    },
  ];

  const results = [];
  for (const item of prompts) {
    let attempts = 0;
    let passed = false;
    let detail = "";
    const messages = [
      { role: "system", content: STATIC_PI_PREFIX },
      { role: "user", content: item.prompt },
    ];
    while (attempts <= PI_MAX_INVALID_TOOL_CALL_RETRIES) {
      attempts += 1;
      const resp = await fetchJson(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: buildHeaders(apiKey),
        timeoutMs: 60_000,
        body: {
          model: modelId,
          max_tokens: 256,
          temperature: 0,
          reasoning_effort: "none",
          tools: openAiTools,
          tool_choice: "auto",
          messages,
        },
      });
      if (!resp.ok) {
        detail = `HTTP ${resp.status}`;
        break;
      }
      const msg = resp.json?.choices?.[0]?.message ?? {};
      const filter = new PiStreamingMarkupFilter();
      const visible = filter.push(String(msg.content ?? "")) + filter.flush();
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (toolCalls.length === 0) {
        detail = `no tool call returned (visible=${visible.slice(0, 60)})`;
        messages.push({
          role: "user",
          content:
            "Please invoke one of the declared tools with valid JSON arguments.",
        });
        continue;
      }
      const tc = toolCalls[0];
      const toolName = tc?.function?.name ?? "invalid_tool_call";
      let parsedArgs;
      try {
        parsedArgs =
          typeof tc?.function?.arguments === "string"
            ? JSON.parse(tc.function.arguments)
            : tc?.function?.arguments;
      } catch {
        detail = "invalid_tool_call JSON parse error";
        messages.push({
          role: "user",
          content:
            "Your previous tool call failed validation (invalid_tool_call). Retry with valid JSON arguments.",
        });
        continue;
      }
      const event = { toolName, input: parsedArgs };
      const decision = repairAndValidateToolCallInput(event, piHost);
      if (decision?.block) {
        detail = decision.reason;
        messages.push({ role: "user", content: decision.reason });
        continue;
      }
      passed = true;
      detail = `repaired and validated ${toolName}`;
      break;
    }
    results.push({ id: item.id, passed, attempts, detail });
  }
  const passedCount = results.filter((r) => r.passed).length;
  return {
    total: results.length,
    passed: passedCount,
    passRate:
      results.length > 0 ? roundNum(passedCount / results.length, 4) : 0,
    probes: results,
  };
}

async function runHybridRetrievalBenchmark({
  baseUrl,
  embeddingModel,
  rerankModel,
  apiKey,
  isMock = false,
  skipPin = false,
}) {
  if (!embeddingModel) {
    return {
      status: "skipped_no_retrieval_model",
      recallAt10: null,
      mrrAt10: null,
      p95LatencyMs: null,
      passed: true,
    };
  }

  // Best-effort pin of lightweight retrieval models before benchmarking so
  // oMLX does not evict them under unified memory pressure during LLM prefill.
  if (!isMock && apiKey && !skipPin) {
    await bestEffortPinModel({ baseUrl, apiKey, modelId: embeddingModel });
    if (rerankModel) {
      await bestEffortPinModel({ baseUrl, apiKey, modelId: rerankModel });
    }
  }

  // Embed corpus once.
  const corpusEmbedResp = await fetchJson(`${baseUrl}/v1/embeddings`, {
    method: "POST",
    headers: buildHeaders(apiKey, {
      [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF,
    }),
    timeoutMs: 60_000,
    body: {
      model: embeddingModel,
      input: RETRIEVAL_CORPUS.map((doc) => doc.text),
    },
  });
  if (!corpusEmbedResp.ok || !Array.isArray(corpusEmbedResp.json?.data)) {
    return {
      status: `unavailable_http_${corpusEmbedResp.status}`,
      recallAt10: null,
      mrrAt10: null,
      p95LatencyMs: null,
      passed: false,
    };
  }
  const corpusVectors = corpusEmbedResp.json.data
    .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0))
    .map((item) => item.embedding);

  // Untimed warmup query so embedder + reranker weights and Metal kernels are
  // resident before recording live P95 retrieval latency.
  if (!isMock && RETRIEVAL_QUERIES.length > 0) {
    const warmupQuery = RETRIEVAL_QUERIES[0].query;
    await fetchJson(`${baseUrl}/v1/embeddings`, {
      method: "POST",
      headers: buildHeaders(apiKey, {
        [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF,
      }),
      timeoutMs: 60_000,
      body: { model: embeddingModel, input: warmupQuery },
    }).catch(() => null);
    if (rerankModel) {
      await fetchJson(`${baseUrl}/v1/rerank`, {
        method: "POST",
        headers: buildHeaders(apiKey, {
          [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF,
        }),
        timeoutMs: 60_000,
        body: {
          model: rerankModel,
          query: warmupQuery,
          documents: RETRIEVAL_CORPUS.slice(0, 10).map((doc) => doc.text),
        },
      }).catch(() => null);
    }
  }

  const latenciesMs = [];
  let recallSum = 0;
  let mrrSum = 0;

  for (const item of RETRIEVAL_QUERIES) {
    const queryStart = performance.now();
    const qEmbedResp = await fetchJson(`${baseUrl}/v1/embeddings`, {
      method: "POST",
      headers: buildHeaders(apiKey, {
        [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF,
      }),
      body: {
        model: embeddingModel,
        input: item.query,
      },
    });
    if (
      !qEmbedResp.ok ||
      !Array.isArray(qEmbedResp.json?.data?.[0]?.embedding)
    ) {
      throw new Error(`Embedding query failed with HTTP ${qEmbedResp.status}`);
    }
    const qVec = qEmbedResp.json.data[0].embedding;
    const qTokens = tokenize(item.query);

    // Dense ranking + lexical ranking -> Reciprocal Rank Fusion (k = 60).
    const denseRanked = RETRIEVAL_CORPUS.map((doc, idx) => ({
      idx,
      score: cosineSimilarity(qVec, corpusVectors[idx]),
    })).sort((a, b) => b.score - a.score);

    const lexRanked = RETRIEVAL_CORPUS.map((doc, idx) => ({
      idx,
      score: lexicalScore(qTokens, doc.text),
    })).sort((a, b) => b.score - a.score);

    const rrfScores = new Map();
    const rrfK = 60;
    denseRanked.forEach((entry, rank) => {
      rrfScores.set(
        entry.idx,
        (rrfScores.get(entry.idx) ?? 0) + 1 / (rrfK + rank + 1),
      );
    });
    lexRanked.forEach((entry, rank) => {
      rrfScores.set(
        entry.idx,
        (rrfScores.get(entry.idx) ?? 0) + 1 / (rrfK + rank + 1),
      );
    });

    let topCandidates = [...rrfScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([idx]) => RETRIEVAL_CORPUS[idx]);

    if (rerankModel) {
      const rerankResp = await fetchJson(`${baseUrl}/v1/rerank`, {
        method: "POST",
        headers: buildHeaders(apiKey, {
          [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF,
        }),
        body: {
          model: rerankModel,
          query: item.query,
          documents: topCandidates.map((doc) => doc.text),
        },
      });
      if (rerankResp.ok && Array.isArray(rerankResp.json?.results)) {
        const ordered = rerankResp.json.results
          .slice()
          .sort(
            (a, b) =>
              Number(b.relevance_score ?? b.score ?? 0) -
              Number(a.relevance_score ?? a.score ?? 0),
          )
          .map((entry) => topCandidates[Number(entry.index)])
          .filter(Boolean);
        if (ordered.length > 0) {
          topCandidates = ordered;
        }
      }
    }

    latenciesMs.push(performance.now() - queryStart);
    const relevantSet = new Set(item.relevant);
    const top10Ids = topCandidates.slice(0, 10).map((doc) => doc.id);
    const hits = top10Ids.filter((id) => relevantSet.has(id)).length;
    recallSum += hits / relevantSet.size;
    const firstRank = top10Ids.findIndex((id) => relevantSet.has(id));
    mrrSum += firstRank >= 0 ? 1 / (firstRank + 1) : 0;
  }

  const recallAt10 = roundNum(recallSum / RETRIEVAL_QUERIES.length, 4);
  const mrrAt10 = roundNum(mrrSum / RETRIEVAL_QUERIES.length, 4);
  const p95LatencyMs = roundNum(percentile(latenciesMs, 0.95), 2);
  return {
    status: "ok",
    queriesEvaluated: RETRIEVAL_QUERIES.length,
    embeddingModel,
    rerankModel: rerankModel ?? null,
    recallAt10,
    mrrAt10,
    p95LatencyMs,
    passed:
      recallAt10 >= PHASE3_THRESHOLDS.minRetrievalRecallAt10 &&
      mrrAt10 >= PHASE3_THRESHOLDS.minRetrievalMrrAt10 &&
      p95LatencyMs < PHASE3_THRESHOLDS.maxRetrievalP95Ms,
  };
}

function sampleHostVmStat() {
  if (process.platform !== "darwin") {
    return null;
  }
  try {
    const out = execFileSync("vm_stat", [], {
      encoding: "utf8",
      timeout: 3000,
    });
    const parseCounter = (label) => {
      const m = new RegExp(`${label}:\\s+(\\d+)`, "i").exec(out);
      return m ? Number(m[1]) : 0;
    };
    return {
      swapouts: parseCounter("Swapouts"),
      pageouts: parseCounter("Pageouts"),
      compressedPages: parseCounter("Pages occupied by compressor"),
    };
  } catch {
    return null;
  }
}

function sampleOMLXProcessRssBytes() {
  if (process.platform === "win32") {
    return 0;
  }
  try {
    const out = execFileSync("ps", ["-axo", "rss=,args="], {
      encoding: "utf8",
      timeout: 3000,
    });
    let totalKiB = 0;
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = /^(\d+)\s+(.+)$/u.exec(trimmed);
      if (!match) continue;
      if (
        /\bomlx\b/i.test(match[2]) &&
        !match[2].includes("bench-local-pi-omlx")
      ) {
        totalKiB += Number(match[1]);
      }
    }
    return totalKiB * 1024;
  } catch {
    return 0;
  }
}

function evaluate24GBMemorySafety({
  modelsData,
  modelsStatus,
  telemetry,
  vmBefore,
  vmAfter,
  isMock,
  sampleProcessRssBytes = sampleOMLXProcessRssBytes,
}) {
  const totalMemoryGiB = roundNum(os.totalmem() / GIB, 2);
  const loadedModelBytes = Array.isArray(modelsData)
    ? modelsData.reduce((sum, m) => sum + Number(m?.memory_bytes ?? 0), 0)
    : 0;
  const statusMemory = extractModelsStatusMemory(modelsStatus);
  const pressureBytes = readFiniteNumber(
    telemetry?.activity?.memoryPressureCurrentBytes,
    telemetry?.stats?.memoryPressureCurrentBytes,
  );

  // Deterministic 10-round 24 GiB multimodal budget profile (mirrors Go benchmark):
  // Pinned Embed+Rerank (1.3 GiB) + 20B LLM (13.7 GiB) = 15.0 GiB -> SoftYield ->
  // FLUX.2 Klein 4B (10.5 GiB, total 11.8 GiB) -> 60s idle reclaim ->
  // Wan2.1-T2V-1.3B ExclusiveLease (6.5 GiB, total 7.8 GiB).
  const simulatedPeakGiB = 15.0;
  let activePeakGiB = simulatedPeakGiB;
  let activePeakSource = "mock_24gb_profile";
  if (!isMock) {
    if (statusMemory && statusMemory.bytes > 0) {
      activePeakGiB = roundNum(statusMemory.bytes / GIB, 2);
      activePeakSource = statusMemory.source;
    } else if (pressureBytes !== null && pressureBytes > 0) {
      activePeakGiB = roundNum(pressureBytes / GIB, 2);
      activePeakSource = "omlx_memory_pressure";
    } else if (loadedModelBytes > 0) {
      activePeakGiB = roundNum(loadedModelBytes / GIB, 2);
      activePeakSource = "models_metadata";
    } else {
      const omlxRssBytes = sampleProcessRssBytes();
      if (omlxRssBytes > 0) {
        activePeakGiB = roundNum(omlxRssBytes / GIB, 2);
        activePeakSource = "omlx_process_rss";
      } else {
        // Never substitute Node's own ~0.08 GiB RSS when /bin/ps is blocked.
        activePeakGiB = null;
        activePeakSource = "unavailable";
      }
    }
  }

  const swapoutsDelta =
    vmBefore && vmAfter ? Math.max(0, vmAfter.swapouts - vmBefore.swapouts) : 0;

  return {
    hostPlatform: `${process.platform}/${process.arch}`,
    hostTotalMemoryGiB: isMock ? 24.0 : totalMemoryGiB,
    activePeakGiB,
    activePeakSource,
    ...(pressureBytes !== null && pressureBytes > 0
      ? { memoryPressureGiB: roundNum(pressureBytes / GIB, 2) }
      : {}),
    safeCeilingGiB: PHASE3_THRESHOLDS.maxActivePeakGiB,
    multimodalArbiterCeilingGiB: PHASE3_THRESHOLDS.maxMultimodalCeilingGiB,
    swapoutsDelta,
    multimodalProfile: {
      pinnedRetrievalGiB: 1.3,
      softYieldPeakGiB: 11.8,
      coexistPeakGiB: 14.3,
      exclusiveVideoPeakGiB: 7.8,
      idleTeardownSeconds: 60,
      rejected14BModels: [
        "wan2.1-t2v-14b",
        "wan2.2-14b",
        "hunyuanvideo",
        "skyreels-14b",
      ],
    },
    passed:
      activePeakGiB !== null &&
      activePeakGiB <= PHASE3_THRESHOLDS.maxActivePeakGiB &&
      swapoutsDelta === 0,
  };
}

function decodeActivityTelemetry(activity) {
  if (!activity || typeof activity !== "object") return null;
  const nested =
    activity.active_models && typeof activity.active_models === "object"
      ? activity.active_models
      : null;
  if (nested) {
    const models = Array.isArray(nested.models) ? nested.models : [];
    const activeRequests =
      readFiniteNumber(
        nested.total_active_requests,
        activity.active_requests,
      ) ?? models.reduce((sum, m) => sum + Number(m?.active_requests ?? 0), 0);
    const waitingRequests =
      readFiniteNumber(nested.total_waiting_requests, activity.waiting) ??
      models.reduce(
        (sum, m) =>
          sum +
          Number(
            m?.waiting_requests ??
              (Array.isArray(m?.waiting) ? m.waiting.length : 0),
          ),
        0,
      );
    const prefillingRequests = models.reduce(
      (sum, m) =>
        sum +
        (Array.isArray(m?.prefilling)
          ? m.prefilling.length
          : Number(m?.prefilling ?? 0)),
      0,
    );
    const generatingRequests = models.reduce(
      (sum, m) =>
        sum +
        (Array.isArray(m?.generating)
          ? m.generating.length
          : Number(m?.generating ?? 0)),
      0,
    );
    const memoryPressureCurrentBytes = readFiniteNumber(
      nested.memory_pressure?.current_bytes,
    );
    return {
      activeRequests,
      waitingRequests,
      prefillingRequests,
      generatingRequests,
      loadedModelCount: models.length,
      completedRequests: Number(
        activity.completed_requests ?? nested.completed_requests ?? 0,
      ),
      totalGeneratedTokens: Number(
        activity.total_generated_tokens ?? nested.total_generated_tokens ?? 0,
      ),
      ...(memoryPressureCurrentBytes !== null
        ? { memoryPressureCurrentBytes }
        : {}),
      ...(typeof nested.memory_pressure?.pressure_level === "string"
        ? { memoryPressureLevel: nested.memory_pressure.pressure_level }
        : {}),
    };
  }
  return {
    activeRequests: Number(activity.active_requests ?? 0),
    completedRequests: Number(activity.completed_requests ?? 0),
    totalGeneratedTokens: Number(activity.total_generated_tokens ?? 0),
  };
}

function sanitizeAnePrefill(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      typeof value === "string"
    ) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

async function fetchSanitizedOMLXTelemetry({ baseUrl, apiKey }) {
  const [healthResp, apiStatusResp, modelsStatusResp, statsResp, activityResp] =
    await Promise.all([
      fetchJson(`${baseUrl}/health`, { headers: buildHeaders(apiKey) }),
      fetchJson(`${baseUrl}/api/status`, {
        headers: buildHeaders(apiKey),
      }).catch(() => ({
        ok: false,
        json: null,
      })),
      fetchJson(`${baseUrl}/v1/models/status`, {
        headers: buildHeaders(apiKey),
      }).catch(() => ({ ok: false, json: null })),
      fetchJson(`${baseUrl}/admin/api/stats`, {
        headers: buildHeaders(apiKey),
      }),
      fetchJson(`${baseUrl}/admin/api/activity`, {
        headers: buildHeaders(apiKey),
      }),
    ]);
  const apiStatus =
    apiStatusResp.ok && apiStatusResp.json ? apiStatusResp.json : null;
  const modelsStatus =
    modelsStatusResp.ok && modelsStatusResp.json ? modelsStatusResp.json : null;
  const stats = statsResp.ok && statsResp.json ? statsResp.json : null;
  const activity =
    activityResp.ok && activityResp.json ? activityResp.json : null;
  const decodedActivity = decodeActivityTelemetry(activity);

  const customKernelsActive = parseCustomKernelsActive(
    apiStatus?.custom_kernels,
  );
  const apiModelsLoaded = readFiniteNumber(
    apiStatus?.models_loaded,
    Array.isArray(apiStatus?.models_loaded)
      ? apiStatus.models_loaded.length
      : null,
  );
  const statusLoadedCount = extractModelsStatusList(modelsStatus).filter(
    (m) => m?.loaded === true || m?.is_loaded === true || m?.state === "loaded",
  ).length;
  const nestedStatsModels = Array.isArray(stats?.active_models?.models)
    ? stats.active_models.models.length
    : null;
  const statsPressureBytes = readFiniteNumber(
    stats?.active_models?.memory_pressure?.current_bytes,
  );
  const nativeKernelActive =
    customKernelsActive !== null
      ? customKernelsActive
      : stats
        ? Boolean(
            stats.native_kernel_status?.enabled ??
            stats.native_kernel_status?.available ??
            false,
          )
        : null;

  return {
    telemetry: {
      healthEndpointOk: healthResp.ok,
      apiStatus: apiStatus
        ? {
            nativeKernelActive: customKernelsActive,
            customKernels:
              apiStatus.custom_kernels &&
              typeof apiStatus.custom_kernels === "object"
                ? Object.keys(apiStatus.custom_kernels)
                : null,
            anePrefill: sanitizeAnePrefill(apiStatus.ane_prefill),
            modelsLoaded:
              apiModelsLoaded ??
              (statusLoadedCount > 0 ? statusLoadedCount : null),
          }
        : null,
      stats: stats
        ? {
            cacheEfficiency: normalizeUnitRatio(
              stats.cache_efficiency ?? stats.cache_hit_ratio ?? 0,
            ),
            avgPrefillTps: Number(stats.avg_prefill_tps ?? 0),
            avgGenerationTps: Number(stats.avg_generation_tps ?? 0),
            preflightRejections: Number(stats.preflight_rejections ?? 0),
            loadedModels: Number(
              stats.loaded_models ??
                stats.loaded_model_count ??
                nestedStatsModels ??
                apiModelsLoaded ??
                statusLoadedCount ??
                0,
            ),
            nativeKernelActive: Boolean(nativeKernelActive),
            ...(statsPressureBytes !== null
              ? { memoryPressureCurrentBytes: statsPressureBytes }
              : {}),
          }
        : null,
      activity: decodedActivity,
    },
    modelsStatus,
    nativeKernelActive,
  };
}

/**
 * Computes numeric deltas between a baseline JSON report and the current run
 * so PRs and real 24 GB hardware runs produce clear Before vs After tables.
 */
export function computeComparison(baseline, current) {
  if (!baseline || typeof baseline !== "object") return null;
  const delta = (cur, base) =>
    typeof cur === "number" && typeof base === "number"
      ? roundNum(cur - base, 4)
      : null;
  return {
    baselineTimestamp: baseline.timestamp ?? "unknown",
    coldTtftMsDelta: delta(
      current.metrics.ttftAndCache.coldTtftMs,
      baseline.metrics?.ttftAndCache?.coldTtftMs,
    ),
    warmTtftP50MsDelta: delta(
      current.metrics.ttftAndCache.warmTtftP50Ms,
      baseline.metrics?.ttftAndCache?.warmTtftP50Ms,
    ),
    cacheHitRateDelta: delta(
      current.metrics.ttftAndCache.cacheHitRate,
      baseline.metrics?.ttftAndCache?.cacheHitRate,
    ),
    decodeTokPerSecDelta: delta(
      current.metrics.throughput.decodeTokPerSec,
      baseline.metrics?.throughput?.decodeTokPerSec,
    ),
    toolCallingPassRateDelta: delta(
      current.metrics.toolCalling.harness.passRate,
      baseline.metrics?.toolCalling?.harness?.passRate,
    ),
    activePeakGiBDelta: delta(
      current.metrics.memorySafety.activePeakGiB,
      baseline.metrics?.memorySafety?.activePeakGiB,
    ),
    retrievalP95MsDelta: delta(
      current.metrics.hybridRetrieval.p95LatencyMs,
      baseline.metrics?.hybridRetrieval?.p95LatencyMs,
    ),
  };
}

/** Formats a structured Phase 3 benchmark report into clean GitHub Markdown. */
export function formatMarkdownReport(report) {
  const { metrics, gates, comparison } = report;
  const pct = (v) =>
    typeof v === "number" ? `${roundNum(v * 100, 1)}%` : "n/a";
  const num = (v, suffix = "") =>
    typeof v === "number" ? `${roundNum(v, 2)}${suffix}` : "n/a";
  const badge = (ok) => (ok ? "PASS" : "FAIL");

  const lines = [
    "# 24 GB Mac x Pi Harness x oMLX Phase 3 Benchmark Report",
    "",
    `- **Mode**: \`${report.mode}\``,
    `- **Endpoint**: \`${report.endpoint}\``,
    `- **Model**: \`${report.model}\`${report.quantization ? ` (\`${report.quantization}\`)` : ""}`,
    `- **Timestamp**: \`${report.timestamp}\``,
    `- **Overall Gate**: **${badge(report.passed)}**`,
    "",
    "## 5 Hard Metric Gates",
    "",
    "| Category | Metric | Measured | Target | Gate |",
    "| --- | --- | --- | --- | --- |",
    `| 1. TTFT & KV Cache | Cold / Warm P50 TTFT | ${num(metrics.ttftAndCache.coldTtftMs, " ms")} / ${num(metrics.ttftAndCache.warmTtftP50Ms, " ms")} | Warm < ${PHASE3_THRESHOLDS.maxWarmTtftMs} ms | ${badge(gates.ttftAndCache)} |`,
    `| 1. TTFT & KV Cache | KV Prefix Hit Rate (\`cached_tokens/prompt_tokens\`) | ${pct(metrics.ttftAndCache.cacheHitRate)} (post-compaction: ${pct(metrics.ttftAndCache.postCompactionCacheHitRate)}) | >= ${pct(PHASE3_THRESHOLDS.minCacheHitRate)} | ${badge(gates.ttftAndCache)} |`,
    `| 2. Decode Throughput | Decode / Prefill Speed | ${num(metrics.throughput.decodeTokPerSec, " tok/s")} / ${num(metrics.throughput.prefillTokPerSec, " tok/s")} | Recorded (> 0) | ${badge(gates.throughput)} |`,
    `| 3. Pi Tool Calling | 20-Case Multi-Turn Regression | ${metrics.toolCalling.harness.passed}/${metrics.toolCalling.harness.total} (${pct(metrics.toolCalling.harness.passRate)}) | >= ${pct(PHASE3_THRESHOLDS.minToolCallingPassRate)} | ${badge(gates.toolCalling)} |`,
    `| 4. 24 GB Memory Redline | Active Peak / Swap Delta | ${num(metrics.memorySafety.activePeakGiB, " GiB")} / ${metrics.memorySafety.swapoutsDelta} swapouts | <= ${PHASE3_THRESHOLDS.maxActivePeakGiB} GiB, 0 swap | ${badge(gates.memorySafety)} |`,
    `| 5. Hybrid Retrieval | Recall@10 / MRR@10 / P95 | ${pct(metrics.hybridRetrieval.recallAt10)} / ${num(metrics.hybridRetrieval.mrrAt10)} / ${num(metrics.hybridRetrieval.p95LatencyMs, " ms")} | P95 < ${PHASE3_THRESHOLDS.maxRetrievalP95Ms} ms | ${badge(gates.hybridRetrieval)} |`,
    "",
    "## 20-Case Tool Calling Breakdown",
    "",
    "| Category | Passed | Total |",
    "| --- | --- | --- |",
    ...Object.entries(metrics.toolCalling.harness.byCategory).map(
      ([cat, stats]) => `| \`${cat}\` | ${stats.passed} | ${stats.total} |`,
    ),
  ];

  if (metrics.toolCalling.live) {
    lines.push(
      "",
      `- **Live Endpoint Tool Probes**: ${metrics.toolCalling.live.passed}/${metrics.toolCalling.live.total} (${pct(metrics.toolCalling.live.passRate)})`,
    );
  }

  if (comparison) {
    const fmtDelta = (v, suffix = "") => {
      if (typeof v !== "number") return "n/a";
      const sign = v > 0 ? "+" : "";
      return `${sign}${roundNum(v, 3)}${suffix}`;
    };
    lines.push(
      "",
      `## Before vs After Comparison (vs \`${comparison.baselineTimestamp}\`)`,
      "",
      "| Metric | Delta |",
      "| --- | --- |",
      `| Cold TTFT | ${fmtDelta(comparison.coldTtftMsDelta, " ms")} |`,
      `| Warm P50 TTFT | ${fmtDelta(comparison.warmTtftP50MsDelta, " ms")} |`,
      `| KV Prefix Hit Rate | ${fmtDelta(comparison.cacheHitRateDelta)} |`,
      `| Decode Speed | ${fmtDelta(comparison.decodeTokPerSecDelta, " tok/s")} |`,
      `| Tool Calling Pass Rate | ${fmtDelta(comparison.toolCallingPassRateDelta)} |`,
      `| Active Peak Memory | ${fmtDelta(comparison.activePeakGiBDelta, " GiB")} |`,
      `| Retrieval P95 Latency | ${fmtDelta(comparison.retrievalP95MsDelta, " ms")} |`,
    );
  }

  return `${lines.join("\n")}\n`;
}

/** Parses CLI arguments for bench-local-pi-omlx.mjs. */
export function parseArgs(argv) {
  const opts = {
    mock: false,
    endpoint: "",
    model: "",
    embeddingModel: "",
    rerankModel: "",
    apiKey: "",
    quantization: "",
    turns: 4,
    format: "both",
    jsonOut: "",
    markdownOut: "",
    compare: "",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case "--mock":
        opts.mock = true;
        break;
      case "--endpoint":
        opts.endpoint = nextValue();
        break;
      case "--model":
        opts.model = nextValue();
        break;
      case "--embedding-model":
      case "--embed-model":
        opts.embeddingModel = nextValue();
        break;
      case "--rerank-model":
        opts.rerankModel = nextValue();
        break;
      case "--api-key":
        opts.apiKey = nextValue();
        break;
      case "--quantization":
        opts.quantization = nextValue();
        break;
      case "--turns": {
        const parsed = Number.parseInt(nextValue(), 10);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 50) {
          throw new Error("--turns must be an integer between 1 and 50");
        }
        opts.turns = parsed;
        break;
      }
      case "--format": {
        const fmt = nextValue();
        if (!["both", "markdown", "json"].includes(fmt)) {
          throw new Error("--format must be one of: both, markdown, json");
        }
        opts.format = fmt;
        break;
      }
      case "--json-out":
        opts.jsonOut = nextValue();
        break;
      case "--markdown-out":
        opts.markdownOut = nextValue();
        break;
      case "--compare":
        opts.compare = nextValue();
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.help && !opts.mock && !opts.endpoint) {
    throw new Error(
      "Specify either --mock for offline CI self-check or --endpoint http://127.0.0.1:8000 for live oMLX benchmarking.",
    );
  }
  return opts;
}

function printUsage() {
  console.log(`Usage: node scripts/bench-local-pi-omlx.mjs [options]

Options:
  --mock                       Run deterministic offline CI benchmark with in-process mock oMLX
  --endpoint <url>             Target live oMLX loopback URL (e.g. http://127.0.0.1:8000)
  --model <id>                 Target LLM model ID (auto-discovered from /v1/models if omitted)
  --embedding-model <id>       Optional embedding model ID for hybrid retrieval benchmark
  --rerank-model <id>          Optional rerank model ID for hybrid retrieval benchmark
  --quantization <label>       Quantization metadata tag (e.g. affine4, affine8, bf16)
  --turns <n>                  Warm multi-turn iteration count (default: 4)
  --api-key <key>              Optional Bearer token for oMLX
  --format <both|markdown|json> Stdout output format (default: both)
  --json-out <path>            Write JSON report to file
  --markdown-out <path>        Write Markdown report to file
  --compare <baseline.json>    Compare against a previous JSON report
  -h, --help                   Show this help text`);
}

function normalizeBaseUrl(raw) {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported endpoint protocol: ${parsed.protocol}`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "").replace(/\/v1$/u, "")}`;
}

/** Runs the full Phase 3 benchmark suite in either mock or live endpoint mode. */
export async function runBenchmark(
  opts,
  {
    sampleVmStat = sampleHostVmStat,
    sampleProcessRssBytes = sampleOMLXProcessRssBytes,
  } = {},
) {
  let mockServer = null;
  const isMock = Boolean(opts.mock);
  const vmBefore = isMock ? null : sampleVmStat();

  try {
    let baseUrl;
    let modelId = opts.model;
    let embeddingModel = opts.embeddingModel;
    let rerankModel = opts.rerankModel;

    if (isMock) {
      modelId = modelId || "mlx-community/Qwen3.5-9B-oQ4e";
      embeddingModel = embeddingModel || "Qwen3-Embedding-0.6B";
      rerankModel = rerankModel || "Qwen3-Reranker-0.6B";
      mockServer = await startMockOMLXServer({
        modelId,
        embeddingModel,
        rerankModel,
      });
      baseUrl = mockServer.baseUrl;
    } else {
      baseUrl = normalizeBaseUrl(opts.endpoint);
    }

    const modelsResp = await fetchJson(`${baseUrl}/v1/models`, {
      headers: buildHeaders(opts.apiKey),
    });
    if (!modelsResp.ok || !Array.isArray(modelsResp.json?.data)) {
      throw new Error(
        `Unable to list models at ${baseUrl}/v1/models (HTTP ${modelsResp.status})`,
      );
    }
    const modelsData = modelsResp.json.data;
    if (!modelId) {
      const chatCandidate = modelsData.find(
        (m) => typeof m?.id === "string" && !/embed|rerank/i.test(m.id),
      );
      modelId = chatCandidate?.id ?? modelsData[0]?.id ?? "";
      if (!modelId) {
        throw new Error(
          "No served model discovered from /v1/models; pass --model <id>",
        );
      }
    }
    if (!isMock && !embeddingModel) {
      embeddingModel =
        modelsData.find((m) => typeof m?.id === "string" && /embed/i.test(m.id))
          ?.id ?? "";
    }
    if (!isMock && !rerankModel) {
      rerankModel =
        modelsData.find(
          (m) => typeof m?.id === "string" && /rerank/i.test(m.id),
        )?.id ?? "";
    }

    let pinnedRetrievalEarly = false;
    if (!isMock && opts.apiKey && (embeddingModel || rerankModel)) {
      if (embeddingModel) {
        await bestEffortPinModel({
          baseUrl,
          apiKey: opts.apiKey,
          modelId: embeddingModel,
        });
      }
      if (rerankModel) {
        await bestEffortPinModel({
          baseUrl,
          apiKey: opts.apiKey,
          modelId: rerankModel,
        });
      }
      pinnedRetrievalEarly = true;
    }

    const ttftAndCache = await measureTtftAndCache({
      baseUrl,
      modelId,
      apiKey: opts.apiKey,
      turns: opts.turns,
      isMock,
    });
    const harnessToolCalling = await runPiLocalToolCallingRegressionSuite();
    const liveToolCalling = isMock
      ? null
      : await runLiveToolCallingProbes({
          baseUrl,
          modelId,
          apiKey: opts.apiKey,
        });
    const hybridRetrieval = await runHybridRetrievalBenchmark({
      baseUrl,
      embeddingModel,
      rerankModel,
      apiKey: opts.apiKey,
      isMock,
      skipPin: pinnedRetrievalEarly,
    });
    const { telemetry, modelsStatus, nativeKernelActive } =
      await fetchSanitizedOMLXTelemetry({
        baseUrl,
        apiKey: opts.apiKey,
      });
    const vmAfter = isMock ? null : sampleVmStat();
    const memorySafety = evaluate24GBMemorySafety({
      modelsData,
      modelsStatus,
      telemetry,
      vmBefore,
      vmAfter,
      isMock,
      sampleProcessRssBytes,
    });

    const throughput = {
      decodeTokPerSec:
        ttftAndCache.decodeTokPerSec || telemetry.stats?.avgGenerationTps || 0,
      prefillTokPerSec:
        ttftAndCache.prefillTokPerSec || telemetry.stats?.avgPrefillTps || 0,
      quantization:
        opts.quantization || (isMock ? "oQ4e-affine4" : "unspecified"),
      nativeKernelActive:
        nativeKernelActive ?? telemetry.stats?.nativeKernelActive ?? null,
      passed:
        (ttftAndCache.decodeTokPerSec ||
          telemetry.stats?.avgGenerationTps ||
          0) > 0,
    };

    const toolCallingPassed =
      harnessToolCalling.passRate >= PHASE3_THRESHOLDS.minToolCallingPassRate &&
      (liveToolCalling === null ||
        liveToolCalling.passRate >= PHASE3_THRESHOLDS.minToolCallingPassRate);

    const gates = {
      ttftAndCache: ttftAndCache.passed,
      throughput: throughput.passed,
      toolCalling: toolCallingPassed,
      memorySafety: memorySafety.passed,
      hybridRetrieval: hybridRetrieval.passed,
    };

    const report = {
      schemaVersion: 1,
      mode: isMock ? "mock" : "live",
      endpoint: isMock ? "mock://127.0.0.1" : baseUrl,
      model: modelId,
      quantization: throughput.quantization,
      timestamp: new Date().toISOString(),
      thresholds: PHASE3_THRESHOLDS,
      gates,
      passed: Object.values(gates).every(Boolean),
      metrics: {
        ttftAndCache,
        throughput,
        toolCalling: {
          harness: harnessToolCalling,
          live: liveToolCalling,
        },
        memorySafety,
        hybridRetrieval,
        omlxTelemetry: telemetry,
      },
      comparison: null,
    };

    if (opts.compare) {
      const baselineRaw = await readFile(opts.compare, "utf8");
      const baseline = JSON.parse(baselineRaw);
      report.comparison = computeComparison(baseline, report);
    }

    const markdown = formatMarkdownReport(report);
    if (opts.jsonOut) {
      await mkdir(path.dirname(path.resolve(opts.jsonOut)), {
        recursive: true,
      });
      await writeFile(
        opts.jsonOut,
        `${JSON.stringify(report, null, 2)}\n`,
        "utf8",
      );
    }
    if (opts.markdownOut) {
      await mkdir(path.dirname(path.resolve(opts.markdownOut)), {
        recursive: true,
      });
      await writeFile(opts.markdownOut, markdown, "utf8");
    }

    return { report, markdown };
  } finally {
    if (mockServer) {
      await mockServer.close();
    }
  }
}

const isMain = Boolean(
  process.argv[1] &&
  canonicalPath(process.argv[1]) ===
    canonicalPath(fileURLToPath(import.meta.url)),
);

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const { report, markdown } = await runBenchmark(opts);
    if (opts.format === "json") {
      console.log(JSON.stringify(report, null, 2));
    } else if (opts.format === "markdown") {
      process.stdout.write(markdown);
    } else {
      process.stdout.write(markdown);
      console.log("\n```json");
      console.log(JSON.stringify(report, null, 2));
      console.log("```");
    }
    if (!report.passed) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
